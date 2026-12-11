export type WorkspaceRole = 'owner' | 'admin' | 'editor';
export type MemberAvailability = 'available' | 'busy' | 'away' | 'offline';

export type WorkspaceSummary = {
  id: string;
  name: string;
  role: WorkspaceRole;
};

export type WorkspaceMember = {
  user_id: string;
  role: WorkspaceRole;
  display_name: string;
  email?: string;
  avatar_url?: string | null;
  availability: MemberAvailability;
  specialty?: string;
  bio?: string;
};

export type WorkspaceInvitation = {
  id: string;
  workspace_id: string;
  workspace_name: string;
  email: string;
  role: Exclude<WorkspaceRole, 'owner'>;
  status: 'pending' | 'accepted' | 'declined' | 'cancelled';
  expires_at: string;
  created_at: string;
};

export type EditFlowAccountSearchResult = {
  user_id: string;
  display_name: string;
  email: string;
  avatar_url: string | null;
};

export type WelcomeStartupAction =
  | { kind: 'home' }
  | { kind: 'board' }
  | { kind: 'notifications'; workspaceId?: string }
  | { kind: 'task'; taskId: string; workspaceId: string };

export type Board = {
  id: string;
  name: string;
  workspace_id: string;
};

export type BoardColumn = {
  id: string;
  board_id: string;
  name: string;
  position: number;
  color: string | null;
  is_completion: boolean;
  automation_register_start: boolean;
  automation_client_review: boolean;
  automation_required_link_category: TaskLinkCategory | null;
  automation_notify_admins: boolean;
  automation_inactivity_days: number | null;
  wip_limit: number | null;
};

export type Client = {
  id: string;
  workspace_id: string;
  name: string;
  email: string | null;
  youtube_channel_url: string | null;
  youtube_channel_id: string | null;
  youtube_channel_title: string | null;
  youtube_thumbnail_url: string | null;
  youtube_subscriber_count: number | null;
  youtube_average_views: number | null;
  youtube_uploads_per_month: number | null;
  youtube_video_count: number | null;
  youtube_last_synced_at: string | null;
};

export type TaskPriority = 'low' | 'normal' | 'high' | 'urgent';
export type TaskContentType = 'video' | 'short';

export type ClientTaskTemplate = {
  client_id: string;
  workspace_id: string;
  title_template: string;
  description_template: string;
  priority: TaskPriority;
  assignee_id: string | null;
  due_offset_days: number;
  due_business_days: boolean;
  link_label: string;
  created_by: string;
  created_at: string;
  updated_at: string;
};

export type Task = {
  id: string;
  workspace_id: string;
  board_id: string;
  column_id: string;
  client_id: string | null;
  assignee_id: string | null;
  revision_round: number;
  title: string;
  description: string;
  priority: TaskPriority;
  content_type: TaskContentType;
  position: number;
  due_at: string | null;
  completed_at: string | null;
  started_at: string | null;
  started_by: string | null;
  first_sent_at: string | null;
  first_sent_due_at: string | null;
  first_sent_late: boolean | null;
  archived_at: string | null;
  archived_by: string | null;
  blocked_reason: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
};

export type BillingPricingModel = 'per_video' | 'bundle';
export type BillingCurrency = 'USD' | 'BRL';
export type PaymentMethod = 'none' | 'paypal_international' | 'wise_ach' | 'wise_wire' | 'custom';

export type ClientBillingSetting = {
  client_id: string;
  workspace_id: string;
  currency: BillingCurrency;
  pricing_model: BillingPricingModel;
  amount_usd: number;
  bundle_size: number;
  /** Price of one short. Per-video clients only, or bundles without shorts. */
  short_amount: number | null;
  /** Shorts that complete a bundle together with bundle_size videos. */
  bundle_short_count: number;
  payment_method: PaymentMethod;
  fee_percent: number;
  fee_fixed_usd: number;
  conversion_spread_percent: number;
  created_at: string;
  updated_at: string;
};

export type EditorCompensationSetting = {
  workspace_id: string;
  editor_user_id: string;
  currency: BillingCurrency;
  amount_per_video: number;
  created_at: string;
  updated_at: string;
};

export type EditorClientCompensationRate = {
  workspace_id: string;
  editor_user_id: string;
  client_id: string;
  currency: BillingCurrency;
  amount_per_video: number;
  created_at: string;
  updated_at: string;
};

export type EditorCostEntry = {
  id: string;
  workspace_id: string;
  task_id: string;
  editor_user_id: string | null;
  editor_name: string;
  client_id: string | null;
  task_title: string;
  currency: BillingCurrency;
  amount: number;
  rate_source: 'default' | 'client';
  completed_at: string;
  created_at: string;
  updated_at: string;
};

export type EarningStatus = 'pending' | 'received';

export type Earning = {
  id: string;
  workspace_id: string;
  client_id: string | null;
  source_type: BillingPricingModel | 'manual';
  description: string;
  item_count: number;
  currency: BillingCurrency;
  amount_usd: number;
  net_amount_usd: number;
  payment_method: PaymentMethod;
  fee_percent: number;
  fee_fixed_usd: number;
  conversion_spread_percent: number;
  status: EarningStatus;
  earned_at: string;
  received_at: string | null;
  exchange_rate_brl: number | null;
  amount_brl: number | null;
  payment_id: string | null;
  created_at: string;
  updated_at: string;
};

export type EarningPayment = {
  id: string;
  workspace_id: string;
  client_id: string | null;
  currency: BillingCurrency;
  payment_method: PaymentMethod;
  entry_count: number;
  item_count: number;
  gross_amount: number;
  estimated_net_amount: number;
  fee_percent: number;
  fee_fixed: number;
  conversion_spread_percent: number;
  received_amount_brl: number;
  effective_exchange_rate: number;
  period_start: string;
  period_end: string;
  received_at: string;
  created_by: string;
  created_at: string;
};

export type EarningEvent = {
  id: string;
  workspace_id: string;
  client_id: string;
  task_id: string | null;
  task_title: string;
  completed_at: string;
  content_type: TaskContentType;
  pricing_model: BillingPricingModel;
  currency: BillingCurrency;
  amount_usd: number;
  bundle_size: number;
  bundle_short_count: number;
  payment_method: PaymentMethod;
  fee_percent: number;
  fee_fixed_usd: number;
  conversion_spread_percent: number;
  earning_id: string | null;
  created_at: string;
};

export type TaskLinkCategory = 'download' | 'briefing' | 'reference' | 'review' | 'delivery';

export type TaskLink = {
  id: string;
  task_id: string;
  label: string;
  url: string;
  category: TaskLinkCategory;
  expires_at: string | null;
  created_by: string;
  created_at: string;
};

export type TaskDraft = {
  blocked_reason: string;
  title: string;
  description: string;
  priority: TaskPriority;
  content_type: TaskContentType;
  due_at: string;
  client_id: string;
  assignee_id: string;
  revision_round: number;
};

export type TaskActivityAction =
  | 'created'
  | 'updated'
  | 'moved'
  | 'assigned'
  | 'link_added'
  | 'link_removed'
  | 'revision_changed'
  | 'comment_added'
  | 'adjustment_requested'
  | 'comment_resolved'
  | 'comment_reopened'
  | 'work_started'
  | 'archived'
  | 'restored';

export type TaskActivity = {
  id: string;
  task_id: string;
  workspace_id: string;
  actor_id: string | null;
  action: TaskActivityAction;
  details: Record<string, string | number | boolean | null>;
  created_at: string;
};

export type TaskCommentKind = 'comment' | 'change_request';

export type TaskComment = {
  id: string;
  task_id: string;
  workspace_id: string;
  author_id: string;
  kind: TaskCommentKind;
  body: string;
  revision_round: number;
  is_resolved: boolean;
  resolved_by: string | null;
  resolved_at: string | null;
  created_at: string;
  updated_at: string;
};

export type AppNotification = {
  id: string;
  workspace_id: string;
  user_id: string;
  task_id: string | null;
  actor_id: string | null;
  type: 'assignment' | 'comment' | 'change_request' | 'task_updated' | 'task_moved' | 'invite_accepted' | 'chat_message' | 'chat_mention' | 'automation_alert';
  conversation_id: string | null;
  message: string;
  read_at: string | null;
  created_at: string;
};

export type ChatConversation = {
  id: string;
  workspace_id: string;
  kind: 'general' | 'direct';
  title: string | null;
  direct_key: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
};

export type ChatConversationMember = {
  conversation_id: string;
  workspace_id: string;
  user_id: string;
  last_read_at: string | null;
  joined_at: string;
};

export type ChatMessage = {
  id: string;
  conversation_id: string;
  workspace_id: string;
  sender_id: string;
  body: string;
  mentions: ChatMention[];
  edited_at: string | null;
  created_at: string;
};

export type ChatMention = {
  user_id: string;
  label: string;
};
