-- Shorts as a separate delivery format.
-- Tasks are either a video or a short. Clients billed per video may have an
-- optional short price; bundles are composed of N videos plus M shorts and only
-- close when both quantities are complete. Shorts never generate editor costs.
-- Received earnings and manual entries are never rewritten.
begin;

-- Task format ---------------------------------------------------------------

alter table public.tasks
add column if not exists content_type text not null default 'video';

alter table public.tasks drop constraint if exists tasks_content_type_check;
alter table public.tasks
add constraint tasks_content_type_check check (content_type in ('video', 'short'));

-- Client pricing ------------------------------------------------------------

alter table public.client_billing_settings
add column if not exists short_amount numeric(12,2),
add column if not exists bundle_short_count integer not null default 0;

alter table public.client_billing_settings drop constraint if exists client_billing_settings_short_amount_check;
alter table public.client_billing_settings
add constraint client_billing_settings_short_amount_check
check (short_amount is null or short_amount > 0);

alter table public.client_billing_settings drop constraint if exists client_billing_settings_bundle_short_count_check;
alter table public.client_billing_settings
add constraint client_billing_settings_bundle_short_count_check
check (bundle_short_count between 0 and 1000 and (pricing_model = 'bundle' or bundle_short_count = 0));

-- Delivery events keep the format and the bundle composition they were priced with.
alter table public.earning_events
add column if not exists content_type text not null default 'video',
add column if not exists bundle_short_count integer not null default 0;

alter table public.earning_events drop constraint if exists earning_events_content_type_check;
alter table public.earning_events
add constraint earning_events_content_type_check check (content_type in ('video', 'short'));

alter table public.earning_events drop constraint if exists earning_events_bundle_short_count_check;
alter table public.earning_events
add constraint earning_events_bundle_short_count_check check (bundle_short_count between 0 and 1000);

-- Pricing rules -------------------------------------------------------------

-- How one delivery of the given format is priced for a client.
-- pricing_model is null when the delivery is not billable.
create or replace function public.client_earning_terms(
  billing public.client_billing_settings,
  item_type text,
  out pricing_model text,
  out amount numeric,
  out bundle_size integer,
  out bundle_short_count integer
)
language plpgsql
immutable
set search_path = ''
as $$
begin
  if billing.client_id is null then return; end if;

  if item_type = 'short' then
    if billing.pricing_model = 'bundle' and billing.bundle_short_count > 0 then
      pricing_model := 'bundle';
      amount := billing.amount_usd;
      bundle_size := billing.bundle_size;
      bundle_short_count := billing.bundle_short_count;
    elsif billing.short_amount is not null then
      -- Per-video clients, or bundles without shorts: the short is charged on its own.
      pricing_model := 'per_video';
      amount := billing.short_amount;
      bundle_size := 1;
      bundle_short_count := 0;
    end if;
    return;
  end if;

  pricing_model := billing.pricing_model;
  amount := billing.amount_usd;
  bundle_size := case when billing.pricing_model = 'bundle' then billing.bundle_size else 1 end;
  bundle_short_count := case when billing.pricing_model = 'bundle' then billing.bundle_short_count else 0 end;
end;
$$;

create or replace function public.earning_bundle_description(video_count integer, short_count integer)
returns text
language sql
immutable
set search_path = ''
as $$
  select 'Pacote de ' || video_count || case when video_count = 1 then ' vídeo' else ' vídeos' end
    || case
      when short_count > 0 then ' e ' || short_count || case when short_count = 1 then ' short' else ' shorts' end
      else ''
    end;
$$;

-- Registers the delivery of one completed task, if the client prices its format.
create or replace function public.insert_task_earning_event(
  task_row public.tasks,
  billing public.client_billing_settings
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  terms record;
begin
  if task_row.completed_at is null or task_row.client_id is null or billing.client_id is null then
    return false;
  end if;

  select * into terms from public.client_earning_terms(billing, task_row.content_type);
  if terms.pricing_model is null then return false; end if;

  insert into public.earning_events (
    workspace_id,
    client_id,
    task_id,
    task_title,
    completed_at,
    content_type,
    pricing_model,
    currency,
    amount_usd,
    bundle_size,
    bundle_short_count,
    payment_method,
    fee_percent,
    fee_fixed_usd,
    conversion_spread_percent
  ) values (
    task_row.workspace_id,
    task_row.client_id,
    task_row.id,
    task_row.title,
    task_row.completed_at,
    task_row.content_type,
    terms.pricing_model,
    billing.currency,
    terms.amount,
    terms.bundle_size,
    terms.bundle_short_count,
    billing.payment_method,
    billing.fee_percent,
    billing.fee_fixed_usd,
    billing.conversion_spread_percent
  ) on conflict (task_id) do nothing;

  return found;
end;
$$;

create or replace function public.record_task_earning()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  billing public.client_billing_settings%rowtype;
begin
  if new.completed_at is null or new.client_id is null then return new; end if;
  if tg_op = 'UPDATE' and old.completed_at is not distinct from new.completed_at then return new; end if;

  select * into billing
  from public.client_billing_settings
  where client_id = new.client_id and workspace_id = new.workspace_id;

  if billing.client_id is null then return new; end if;

  perform public.insert_task_earning_event(new, billing);
  perform public.process_client_earning_events(new.client_id);
  return new;
end;
$$;

-- Groups pending deliveries into earnings. Per-video deliveries become one
-- earning each; a bundle closes only with all of its videos and all of its shorts.
create or replace function public.process_client_earning_events(target_client uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  pricing_group record;
  video_ids uuid[];
  short_ids uuid[];
  selected_event_ids uuid[];
  generated_earning_id uuid;
  generated_at timestamptz;
  first_event public.earning_events%rowtype;
begin
  for pricing_group in
    select distinct
      pricing_model,
      currency,
      amount_usd,
      bundle_size,
      bundle_short_count,
      payment_method,
      fee_percent,
      fee_fixed_usd,
      conversion_spread_percent
    from public.earning_events
    where client_id = target_client and earning_id is null
  loop
    loop
      if pricing_group.pricing_model = 'per_video' then
        select coalesce(array_agg(selected.id), '{}'::uuid[])
        into selected_event_ids
        from (
          select id
          from public.earning_events
          where client_id = target_client
            and earning_id is null
            and pricing_model = pricing_group.pricing_model
            and currency = pricing_group.currency
            and amount_usd = pricing_group.amount_usd
            and bundle_size = pricing_group.bundle_size
            and bundle_short_count = pricing_group.bundle_short_count
            and payment_method = pricing_group.payment_method
            and fee_percent = pricing_group.fee_percent
            and fee_fixed_usd = pricing_group.fee_fixed_usd
            and conversion_spread_percent = pricing_group.conversion_spread_percent
          order by completed_at, id
          limit 1
          for update skip locked
        ) as selected;

        exit when cardinality(selected_event_ids) < 1;
      else
        select coalesce(array_agg(selected.id order by selected.completed_at, selected.id), '{}'::uuid[])
        into video_ids
        from (
          select id, completed_at
          from public.earning_events
          where client_id = target_client
            and earning_id is null
            and content_type = 'video'
            and pricing_model = pricing_group.pricing_model
            and currency = pricing_group.currency
            and amount_usd = pricing_group.amount_usd
            and bundle_size = pricing_group.bundle_size
            and bundle_short_count = pricing_group.bundle_short_count
            and payment_method = pricing_group.payment_method
            and fee_percent = pricing_group.fee_percent
            and fee_fixed_usd = pricing_group.fee_fixed_usd
            and conversion_spread_percent = pricing_group.conversion_spread_percent
          order by completed_at, id
          limit pricing_group.bundle_size
          for update skip locked
        ) as selected;

        select coalesce(array_agg(selected.id order by selected.completed_at, selected.id), '{}'::uuid[])
        into short_ids
        from (
          select id, completed_at
          from public.earning_events
          where client_id = target_client
            and earning_id is null
            and content_type = 'short'
            and pricing_model = pricing_group.pricing_model
            and currency = pricing_group.currency
            and amount_usd = pricing_group.amount_usd
            and bundle_size = pricing_group.bundle_size
            and bundle_short_count = pricing_group.bundle_short_count
            and payment_method = pricing_group.payment_method
            and fee_percent = pricing_group.fee_percent
            and fee_fixed_usd = pricing_group.fee_fixed_usd
            and conversion_spread_percent = pricing_group.conversion_spread_percent
          order by completed_at, id
          limit pricing_group.bundle_short_count
          for update skip locked
        ) as selected;

        exit when cardinality(video_ids) < pricing_group.bundle_size
          or cardinality(short_ids) < pricing_group.bundle_short_count;

        selected_event_ids := video_ids || short_ids;
      end if;

      select max(completed_at) into generated_at
      from public.earning_events
      where id = any(selected_event_ids);

      select * into first_event
      from public.earning_events
      where id = any(selected_event_ids)
      order by completed_at, id
      limit 1;

      insert into public.earnings (
        workspace_id,
        client_id,
        source_type,
        description,
        item_count,
        currency,
        amount_usd,
        net_amount_usd,
        payment_method,
        fee_percent,
        fee_fixed_usd,
        conversion_spread_percent,
        earned_at
      ) values (
        first_event.workspace_id,
        target_client,
        pricing_group.pricing_model,
        case
          when pricing_group.pricing_model = 'per_video' then first_event.task_title
          else public.earning_bundle_description(pricing_group.bundle_size, pricing_group.bundle_short_count)
        end,
        cardinality(selected_event_ids),
        pricing_group.currency,
        pricing_group.amount_usd,
        public.calculate_net_usd(
          pricing_group.amount_usd,
          pricing_group.fee_percent,
          pricing_group.fee_fixed_usd,
          pricing_group.conversion_spread_percent
        ),
        pricing_group.payment_method,
        pricing_group.fee_percent,
        pricing_group.fee_fixed_usd,
        pricing_group.conversion_spread_percent,
        generated_at
      )
      returning id into generated_earning_id;

      update public.earning_events
      set earning_id = generated_earning_id
      where id = any(selected_event_ids);
    end loop;
  end loop;
end;
$$;

-- Re-applies the current client rule to everything not yet received.
create or replace function public.sync_client_earnings(target_client uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  target_workspace uuid;
  billing public.client_billing_settings%rowtype;
  event_row record;
  terms record;
  pending_task public.tasks%rowtype;
begin
  select workspace_id into target_workspace from public.clients where id = target_client;

  if target_workspace is null or not public.has_workspace_role(
    target_workspace,
    array['owner']::public.workspace_role[]
  ) then
    raise exception 'Only the workspace owner can manage earnings';
  end if;

  select * into billing
  from public.client_billing_settings
  where client_id = target_client and workspace_id = target_workspace;

  if billing.client_id is null then
    raise exception 'Configure client billing before synchronizing earnings';
  end if;

  -- Pending automatic earnings are rebuilt from their deliveries under the
  -- current rule (for example, when a bundle gains shorts). Received earnings,
  -- earnings inside a payment and manual entries are kept as registered.
  update public.earning_events
  set earning_id = null
  where earning_id in (
    select id from public.earnings
    where client_id = target_client
      and status = 'pending'
      and source_type <> 'manual'
      and payment_id is null
  );

  delete from public.earnings
  where client_id = target_client
    and status = 'pending'
    and source_type <> 'manual'
    and payment_id is null;

  for event_row in
    select event.id, coalesce(task.content_type, event.content_type) as content_type
    from public.earning_events as event
    left join public.tasks as task on task.id = event.task_id
    where event.client_id = target_client and event.earning_id is null
    for update of event
  loop
    select * into terms from public.client_earning_terms(billing, event_row.content_type);

    if terms.pricing_model is null then
      delete from public.earning_events where id = event_row.id;
    else
      update public.earning_events
      set
        content_type = event_row.content_type,
        pricing_model = terms.pricing_model,
        currency = billing.currency,
        amount_usd = terms.amount,
        bundle_size = terms.bundle_size,
        bundle_short_count = terms.bundle_short_count,
        payment_method = billing.payment_method,
        fee_percent = billing.fee_percent,
        fee_fixed_usd = billing.fee_fixed_usd,
        conversion_spread_percent = billing.conversion_spread_percent
      where id = event_row.id;
    end if;
  end loop;

  update public.tasks as task_row
  set completed_at = coalesce(task_row.completed_at, task_row.updated_at)
  from public.columns as column_row
  where task_row.client_id = target_client
    and column_row.id = task_row.column_id
    and column_row.is_completion
    and task_row.completed_at is null;

  for pending_task in
    select candidate.*
    from public.tasks as candidate
    where candidate.client_id = target_client
      and candidate.completed_at is not null
      and not exists (select 1 from public.earning_events where task_id = candidate.id)
  loop
    perform public.insert_task_earning_event(pending_task, billing);
  end loop;

  perform public.process_client_earning_events(target_client);
end;
$$;

-- Changing the format of a completed task re-prices its delivery, as long as
-- its earning has not been received yet.
create or replace function public.reconcile_task_content_type()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  target_event public.earning_events%rowtype;
  target_earning public.earnings%rowtype;
  billing public.client_billing_settings%rowtype;
begin
  if old.content_type is not distinct from new.content_type or new.completed_at is null then
    return new;
  end if;

  select * into target_event
  from public.earning_events
  where task_id = new.id
  for update;

  if target_event.id is not null then
    if target_event.earning_id is not null then
      select * into target_earning
      from public.earnings
      where id = target_event.earning_id
      for update;

      if target_earning.status = 'received' or target_earning.payment_id is not null then
        raise exception 'O ganho desta entrega já foi recebido. Desfaça o recebimento em Ganhos antes de mudar o formato.';
      end if;

      update public.earning_events
      set earning_id = null
      where earning_id = target_earning.id;

      delete from public.earnings
      where id = target_earning.id and status = 'pending' and source_type <> 'manual';
    end if;

    delete from public.earning_events where id = target_event.id;
  end if;

  if new.client_id is not null then
    select * into billing
    from public.client_billing_settings
    where client_id = new.client_id and workspace_id = new.workspace_id;

    if billing.client_id is not null then
      perform public.insert_task_earning_event(new, billing);
    end if;
  end if;

  if target_event.client_id is not null then
    perform public.process_client_earning_events(target_event.client_id);
  end if;
  if new.client_id is not null and new.client_id is distinct from target_event.client_id then
    perform public.process_client_earning_events(new.client_id);
  end if;

  return new;
end;
$$;

drop trigger if exists tasks_reconcile_content_type on public.tasks;
create trigger tasks_reconcile_content_type
after update of content_type on public.tasks
for each row execute function public.reconcile_task_content_type();

-- Editor costs: shorts are not paid to editors --------------------------------

create or replace function public.refresh_task_editor_cost(
  target_task uuid,
  overwrite_existing boolean default true
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  task_row public.tasks%rowtype;
  selected_currency text;
  selected_amount numeric(12,2);
  selected_source text;
  selected_editor_name text;
begin
  select * into task_row
  from public.tasks
  where id = target_task;

  if task_row.id is null then return false; end if;

  if task_row.completed_at is null or task_row.content_type = 'short' then
    delete from public.editor_cost_entries where task_id = target_task;
    return false;
  end if;

  if not overwrite_existing and exists (
    select 1 from public.editor_cost_entries where task_id = target_task
  ) then
    return false;
  end if;

  if task_row.assignee_id is null or not exists (
    select 1
    from public.workspace_members as membership
    where membership.workspace_id = task_row.workspace_id
      and membership.user_id = task_row.assignee_id
      and membership.role = 'editor'
  ) then
    return false;
  end if;

  select chosen.currency, chosen.amount_per_video, chosen.rate_source
  into selected_currency, selected_amount, selected_source
  from (
    select rate.currency, rate.amount_per_video, 'client'::text as rate_source, 1 as priority
    from public.editor_client_compensation_rates as rate
    where task_row.client_id is not null
      and rate.workspace_id = task_row.workspace_id
      and rate.editor_user_id = task_row.assignee_id
      and rate.client_id = task_row.client_id

    union all

    select setting.currency, setting.amount_per_video, 'default'::text as rate_source, 2 as priority
    from public.editor_compensation_settings as setting
    where setting.workspace_id = task_row.workspace_id
      and setting.editor_user_id = task_row.assignee_id
  ) as chosen
  order by chosen.priority
  limit 1;

  if selected_amount is null then return false; end if;

  select coalesce(nullif(trim(profile.display_name), ''), 'Editor')
  into selected_editor_name
  from public.profiles as profile
  where profile.id = task_row.assignee_id;

  insert into public.editor_cost_entries (
    workspace_id,
    task_id,
    editor_user_id,
    editor_name,
    client_id,
    task_title,
    currency,
    amount,
    rate_source,
    completed_at
  ) values (
    task_row.workspace_id,
    task_row.id,
    task_row.assignee_id,
    coalesce(selected_editor_name, 'Editor'),
    task_row.client_id,
    task_row.title,
    selected_currency,
    selected_amount,
    selected_source,
    task_row.completed_at
  )
  on conflict (task_id) do update
  set editor_user_id = excluded.editor_user_id,
      editor_name = excluded.editor_name,
      client_id = excluded.client_id,
      task_title = excluded.task_title,
      currency = excluded.currency,
      amount = excluded.amount,
      rate_source = excluded.rate_source,
      completed_at = excluded.completed_at;

  return true;
end;
$$;

create or replace function public.record_task_editor_cost()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'UPDATE'
     and old.completed_at is not distinct from new.completed_at
     and old.content_type is not distinct from new.content_type then
    return new;
  end if;

  perform public.refresh_task_editor_cost(new.id, true);
  return new;
end;
$$;

-- Editors cannot change the format, like other planning details ---------------

create or replace function public.enforce_editor_task_update()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if public.has_workspace_role(
    old.workspace_id,
    array['editor']::public.workspace_role[]
  ) then
    if old.archived_at is not null then
      raise exception 'Archived tasks must be restored before they can be updated';
    end if;

    if old.assignee_id is distinct from auth.uid()
       or new.assignee_id is distinct from auth.uid() then
      raise exception 'Editors can only update tasks assigned to them';
    end if;

    if row(
      new.workspace_id, new.board_id, new.client_id, new.title,
      new.description, new.priority, new.due_at, new.created_by,
      new.archived_at, new.archived_by, new.content_type
    ) is distinct from row(
      old.workspace_id, old.board_id, old.client_id, old.title,
      old.description, old.priority, old.due_at, old.created_by,
      old.archived_at, old.archived_by, old.content_type
    ) then
      raise exception 'Editors cannot change task planning details';
    end if;
  end if;

  return new;
end;
$$;

-- Task creation and duplication keep the format --------------------------------

drop function if exists public.create_task_with_download_link(
  uuid, uuid, uuid, uuid, uuid, text, text, text, numeric, timestamptz, integer, text, text
);

create or replace function public.create_task_with_download_link(
  workspace_target uuid,
  board_target uuid,
  column_target uuid,
  client_target uuid,
  assignee_target uuid,
  task_title text,
  task_description text,
  task_priority text,
  task_position numeric,
  task_due_at timestamptz,
  task_revision_round integer,
  download_label text,
  download_url text,
  task_content_type text default 'video'
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  new_task_id uuid;
begin
  if auth.uid() is null or not public.has_workspace_role(
    workspace_target,
    array['owner', 'admin']::public.workspace_role[]
  ) then
    raise exception 'Only workspace owners and admins can create tasks';
  end if;

  if not exists (select 1 from public.boards where id = board_target and workspace_id = workspace_target) then
    raise exception 'The board does not belong to this workspace';
  end if;
  if not exists (select 1 from public.columns where id = column_target and board_id = board_target) then
    raise exception 'The column does not belong to this board';
  end if;
  if client_target is not null and not exists (
    select 1 from public.clients where id = client_target and workspace_id = workspace_target
  ) then
    raise exception 'The client does not belong to this workspace';
  end if;
  if download_url is not null and trim(download_url) <> '' and download_url !~ '^https://' then
    raise exception 'The download URL must use HTTPS';
  end if;

  insert into public.tasks (
    workspace_id, board_id, column_id, client_id, assignee_id, title,
    description, priority, position, due_at, revision_round, created_by, content_type
  ) values (
    workspace_target, board_target, column_target, client_target, assignee_target,
    trim(task_title), trim(task_description), task_priority, task_position,
    task_due_at, task_revision_round, auth.uid(), coalesce(task_content_type, 'video')
  ) returning id into new_task_id;

  if download_url is not null and trim(download_url) <> '' then
    insert into public.task_links (task_id, label, url, category, created_by)
    values (
      new_task_id,
      coalesce(nullif(trim(download_label), ''), 'Arquivos para download'),
      trim(download_url), 'download', auth.uid()
    );
  end if;

  return new_task_id;
end;
$$;

create or replace function public.duplicate_task(target_task uuid, copy_links boolean default false)
returns public.tasks language plpgsql security definer set search_path = '' as $$
declare original public.tasks%rowtype; duplicate public.tasks%rowtype; first_column uuid; next_position numeric;
begin
  select * into original from public.tasks where id = target_task;
  if original.id is null or not public.has_workspace_role(original.workspace_id, array['owner','admin']::public.workspace_role[]) then
    raise exception 'Somente administradores podem duplicar tarefas';
  end if;
  perform 1 from public.boards where id = original.board_id for update;
  select id into first_column from public.columns where board_id = original.board_id and not is_completion order by position,id limit 1;
  if first_column is null then raise exception 'Crie uma etapa antes de Finalizados para duplicar tarefas.'; end if;
  select coalesce(max(position),0)+1000 into next_position from public.tasks where column_id = first_column and archived_at is null;
  insert into public.tasks(workspace_id,board_id,column_id,client_id,assignee_id,title,description,priority,position,created_by,content_type)
  values(original.workspace_id,original.board_id,first_column,original.client_id,original.assignee_id,
    left(original.title,172)||' (cópia)',original.description,original.priority,next_position,auth.uid(),original.content_type) returning * into duplicate;
  if copy_links then
    insert into public.task_links(task_id,label,url,category,created_by)
    select duplicate.id,label,url,category,auth.uid() from public.task_links where task_id = original.id;
  end if;
  return duplicate;
end;
$$;

-- Privileges ------------------------------------------------------------------

revoke all on function public.client_earning_terms(public.client_billing_settings, text) from public, anon, authenticated;
revoke all on function public.earning_bundle_description(integer, integer) from public, anon, authenticated;
revoke all on function public.insert_task_earning_event(public.tasks, public.client_billing_settings) from public, anon, authenticated;
revoke all on function public.reconcile_task_content_type() from public, anon, authenticated;
revoke all on function public.create_task_with_download_link(
  uuid, uuid, uuid, uuid, uuid, text, text, text, numeric, timestamptz, integer, text, text, text
) from public, anon;
grant execute on function public.create_task_with_download_link(
  uuid, uuid, uuid, uuid, uuid, text, text, text, numeric, timestamptz, integer, text, text, text
) to authenticated;

commit;
