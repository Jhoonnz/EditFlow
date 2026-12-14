-- Any task can be deleted, whatever its stage or financial state. Its delivery
-- leaves Ganhos automatically and its editor cost is removed with it.
-- * Pending earnings are undone; a pending bundle returns its other deliveries.
-- * Received earnings of a single delivery are removed, and the payment that
--   contains them is reduced (or removed when nothing else is left in it).
-- * A received bundle keeps its amount while it still has other deliveries:
--   that money was paid for the bundle, not for one video.
begin;

create or replace function public.release_deleted_task_finances()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  target_event public.earning_events%rowtype;
  target_earning public.earnings%rowtype;
  remaining record;
begin
  -- Removing a whole board keeps its financial history, as before; removing a
  -- workspace already removes everything.
  if not exists (select 1 from public.boards where id = old.board_id)
     or not exists (select 1 from public.workspaces where id = old.workspace_id) then
    return old;
  end if;

  -- editor_cost_entries is removed by its own cascade.
  select * into target_event
  from public.earning_events
  where task_id = old.id
  for update;

  if target_event.id is null then return old; end if;

  if target_event.earning_id is not null then
    select * into target_earning
    from public.earnings
    where id = target_event.earning_id
    for update;
  end if;

  delete from public.earning_events where id = target_event.id;

  if target_earning.id is null then return old; end if;

  if target_earning.status = 'pending' then
    update public.earning_events
    set earning_id = null
    where earning_id = target_earning.id;

    delete from public.earnings where id = target_earning.id;
    perform public.process_client_earning_events(target_event.client_id);
    return old;
  end if;

  if target_earning.payment_id is not null then
    perform 1 from public.earning_payments where id = target_earning.payment_id for update;
  end if;

  if exists (select 1 from public.earning_events where earning_id = target_earning.id) then
    update public.earnings
    set item_count = greatest(item_count - 1, 1)
    where id = target_earning.id;
  else
    delete from public.earnings where id = target_earning.id;
  end if;

  if target_earning.payment_id is not null then
    select
      count(*) as entries,
      sum(item_count) as items,
      sum(amount_usd) as gross,
      sum(net_amount_usd) as net,
      sum(amount_brl) as received_brl
    into remaining
    from public.earnings
    where payment_id = target_earning.payment_id;

    if remaining.entries = 0 then
      delete from public.earning_payments where id = target_earning.payment_id;
    else
      update public.earning_payments
      set
        entry_count = remaining.entries,
        item_count = remaining.items,
        gross_amount = remaining.gross,
        estimated_net_amount = remaining.net,
        received_amount_brl = remaining.received_brl
      where id = target_earning.payment_id;
    end if;
  end if;

  return old;
end;
$$;

drop trigger if exists tasks_protect_financial_delete on public.tasks;
drop trigger if exists tasks_release_deleted_finances on public.tasks;
create trigger tasks_release_deleted_finances
before delete on public.tasks
for each row execute function public.release_deleted_task_finances();

drop function if exists public.protect_financial_task_deletion();

revoke all on function public.release_deleted_task_finances() from public, anon, authenticated;

commit;
