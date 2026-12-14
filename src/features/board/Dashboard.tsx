import { type CSSProperties, DragEvent, FormEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { RealtimeChannel, User } from '@supabase/supabase-js';
import editflowMark from '../../assets/editflow-mark.png';
import {
  AlertTriangle,
  Archive,
  ArchiveRestore,
  Bell,
  BriefcaseBusiness,
  CalendarDays,
  CalendarClock,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CheckCircle2,
  Columns3,
  Download,
  ExternalLink,
  GripVertical,
  History,
  LayoutDashboard,
  FileBarChart2,
  Link2,
  List as ListIcon,
  LoaderCircle,
  LogOut,
  Mail,
  MessageSquare,
  MoreHorizontal,
  Plus,
  Search,
  Settings,
  ShieldCheck,
  Smartphone,
  Sparkles,
  Trash2,
  Users,
  Video,
  WalletCards,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react';
import { supabase } from '../../lib/supabase';
import { useLatestRequest } from '../../lib/asyncRequest';
import { fetchAllRows } from '../../lib/paginatedQuery';
import { useDialogFocus } from '../../lib/useDialogFocus';
import { useAppDialog } from '../../components/AppDialog';
import { deliveryLabel, isVisibleDeadline, taskDeadlineDistance } from '../../lib/taskStatus';
import { calculateDueDate, calendarDayOffset } from '../../lib/taskTemplate';
import { matchesTaskFilter, normalizeTaskUrl, taskDraftChanges, type QuickTaskFilter } from '../../lib/kanban';
import { contentTypeLabel, isShortBillable } from '../../lib/contentType';
import { ChatPanel, type ChatOpenRequest } from '../chat/ChatPanel';
import { FinanceView } from '../finance/FinanceView';
import { ProductionReportsView } from '../reports/ProductionReportsView';
import { ClientsView, SettingsView, TeamView, type SettingsTab } from '../workspace/WorkspaceViews';
import { MyWorkView } from '../workspace/MyWorkView';
import { NotificationsMenu } from './NotificationsMenu';
import type {
  AppNotification,
  Board,
  BoardColumn,
  Client,
  ClientTaskTemplate,
  Task,
  TaskActivity,
  TaskComment,
  TaskCommentKind,
  TaskDraft,
  TaskLink,
  TaskLinkCategory,
  TaskContentType,
  TaskPriority,
  WorkspaceSummary,
  WorkspaceMember,
  MemberAvailability,
  WelcomeStartupAction,
} from '../workspace/types';

type Props = {
  user: User;
  workspace: WorkspaceSummary;
  workspaces: WorkspaceSummary[];
  onWorkspaceChange: (id: string) => void;
  onWorkspacesChanged: () => Promise<void>;
  initialView: 'home' | 'board';
  startupAction: WelcomeStartupAction | null;
  onStartupActionHandled: () => void;
};

type SyncStatus = 'connecting' | 'connected' | 'offline' | 'error';
type DashboardView = 'home' | 'board' | 'clients' | 'team' | 'finance' | 'reports' | 'settings';
type ProductionView = 'kanban' | 'list' | 'calendar';
type ClientTaskTemplateDraft = Pick<ClientTaskTemplate,
  'title_template' | 'description_template' | 'priority' | 'assignee_id' | 'due_offset_days' | 'due_business_days' | 'link_label'
>;

const emptyDraft: TaskDraft = {
  blocked_reason: '',
  title: '',
  description: '',
  priority: 'normal',
  content_type: 'video',
  due_at: '',
  client_id: '',
  assignee_id: '',
  revision_round: 1,
};

const columnColors = ['#8b8fa3', '#a78bfa', '#60a5fa', '#f59e0b', '#f97316', '#fb7185', '#34d399', '#22c55e'];

function mergeRealtimeRow<T extends { id: string }>(
  current: T[],
  eventType: string,
  nextRow: Partial<T>,
  previousRow: Partial<T>,
  sort?: (first: T, second: T) => number,
) {
  const rowId = (eventType === 'DELETE' ? previousRow.id : nextRow.id) ?? previousRow.id;
  if (!rowId) return current;
  if (eventType === 'DELETE') return current.filter((row) => row.id !== rowId);

  const existing = current.find((row) => row.id === rowId);
  const merged = existing
    ? current.map((row) => row.id === rowId ? { ...row, ...nextRow } as T : row)
    : [...current, nextRow as T];
  return sort ? merged.slice().sort(sort) : merged;
}

export function Dashboard({ user, workspace, workspaces, onWorkspaceChange, onWorkspacesChanged, initialView, startupAction, onStartupActionHandled }: Props) {
  const canManagePlanning = workspace.role === 'owner' || workspace.role === 'admin';
  const [board, setBoard] = useState<Board | null>(null);
  const [columns, setColumns] = useState<BoardColumn[]>([]);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [clients, setClients] = useState<Client[]>([]);
  const [members, setMembers] = useState<WorkspaceMember[]>([]);
  const [links, setLinks] = useState<TaskLink[]>([]);
  const [inboxNotifications, setInboxNotifications] = useState<AppNotification[]>([]);
  const [hasMoreNotifications, setHasMoreNotifications] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [quickFilter, setQuickFilter] = useState<QuickTaskFilter>('all');
  const [columnDisplayLimits, setColumnDisplayLimits] = useState<Record<string, number>>({});
  const movementBusy = useRef(false);
  const [movingTask, setMovingTask] = useState(false);
  const [undoMove, setUndoMove] = useState<{ task: Task; columnId: string; beforeId: string | null } | null>(null);
  const [syncStatus, setSyncStatus] = useState<SyncStatus>(navigator.onLine ? 'connecting' : 'offline');
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null);
  const [settingsNavigation, setSettingsNavigation] = useState<{ tab: SettingsTab; token: number }>({ tab: 'general', token: 0 });
  const [draggedTaskId, setDraggedTaskId] = useState<string | null>(null);
  const [dropColumnId, setDropColumnId] = useState<string | null>(null);
  const [taskDropTarget, setTaskDropTarget] = useState<{ taskId: string; edge: 'before' | 'after' } | null>(null);
  const [draggedColumnId, setDraggedColumnId] = useState<string | null>(null);
  const [columnDropTarget, setColumnDropTarget] = useState<{ columnId: string; edge: 'before' | 'after' } | null>(null);
  const [editor, setEditor] = useState<{ mode: 'new' | 'edit'; task: Task | null; columnId?: string } | null>(null);
  const [view, setView] = useState<DashboardView>(initialView);
  const [managementOpen, setManagementOpen] = useState(false);
  const [productionView, setProductionView] = useState<ProductionView>('kanban');
  const [columnMenuId, setColumnMenuId] = useState<string | null>(null);
  const [editingColumn, setEditingColumn] = useState<BoardColumn | null>(null);
  const [creatingColumn, setCreatingColumn] = useState(false);
  const [showNotifications, setShowNotifications] = useState(false);
  const [showWorkspaceMenu, setShowWorkspaceMenu] = useState(false);
  const [showCreateWorkspace, setShowCreateWorkspace] = useState(false);
  const [workspaceDraft, setWorkspaceDraft] = useState('');
  const [creatingWorkspace, setCreatingWorkspace] = useState(false);
  const [workspaceDialogError, setWorkspaceDialogError] = useState<string | null>(null);
  const [showLogoutConfirm, setShowLogoutConfirm] = useState(false);
  const [showCompletedTasks, setShowCompletedTasks] = useState(false);
  const [archiveLoading, setArchiveLoading] = useState(false);
  const [archiveLoadedBoardId, setArchiveLoadedBoardId] = useState<string | null>(null);
  const [archiveError, setArchiveError] = useState<string | null>(null);
  const [archiveRetry, setArchiveRetry] = useState(0);
  const [archivingCompletedTasks, setArchivingCompletedTasks] = useState(false);
  const [restoringTaskId, setRestoringTaskId] = useState<string | null>(null);
  const [signingOut, setSigningOut] = useState(false);
  const [liveNotification, setLiveNotification] = useState<AppNotification | null>(null);
  const [profileMemberId, setProfileMemberId] = useState<string | null>(null);
  const [settingsDirty, setSettingsDirty] = useState(false);
  const [chatRequest, setChatRequest] = useState<ChatOpenRequest | null>(null);
  const [presenceActivity, setPresenceActivity] = useState<Record<string, 'active' | 'away'>>({});
  const [presenceReady, setPresenceReady] = useState(false);
  const reloadTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const notificationTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const notificationRef = useRef<HTMLDivElement>(null);
  const workspaceMenuRef = useRef<HTMLDivElement>(null);
  const notificationLimitRef = useRef(30);
  const notificationWorkspaceRef = useRef(workspace.id);
  const boardRef = useRef<Board | null>(null);
  const columnsRef = useRef<BoardColumn[]>([]);
  const tasksRef = useRef<Task[]>([]);
  const membersRef = useRef<WorkspaceMember[]>([]);
  const notificationsRef = useRef<AppNotification[]>([]);
  const { begin: beginBoardRequest, isLatest: isLatestBoardRequest, cancel: cancelBoardRequests } = useLatestRequest();
  const appDialog = useAppDialog();
  useDialogFocus<HTMLElement>(showCreateWorkspace, () => setShowCreateWorkspace(false), !creatingWorkspace, '.workspace-create-dialog');
  useDialogFocus<HTMLElement>(showLogoutConfirm, () => setShowLogoutConfirm(false), !signingOut, '.logout-dialog');
  const handleChatRequestHandled = useCallback(() => setChatRequest(null), []);

  useEffect(() => { boardRef.current = board; }, [board]);
  useEffect(() => { columnsRef.current = columns; }, [columns]);
  useEffect(() => { tasksRef.current = tasks; }, [tasks]);
  useEffect(() => { membersRef.current = members; }, [members]);
  useEffect(() => { notificationsRef.current = inboxNotifications; }, [inboxNotifications]);
  useEffect(() => {
    if (view === 'team' || view === 'clients' || view === 'finance' || view === 'reports') setManagementOpen(true);
  }, [view]);
  useEffect(() => {
    if (!board) return;
    try {
      const savedView = window.localStorage.getItem(productionViewStorageKey(user.id, board.id));
      setProductionView(isProductionView(savedView) ? savedView : 'kanban');
    } catch {
      setProductionView('kanban');
    }
  }, [board?.id, user.id]);

  const changeProductionView = (nextView: ProductionView) => {
    setProductionView(nextView);
    if (!board) return;
    try {
      window.localStorage.setItem(productionViewStorageKey(user.id, board.id), nextView);
    } catch {
      // The selected view still works for this session when storage is unavailable.
    }
  };
  const openSettings = (tab: SettingsTab) => {
    setSettingsNavigation((current) => ({ tab, token: current.token + 1 }));
    setView('settings');
  };
  const navigateTo = async (nextView: DashboardView) => {
    if (view === 'settings' && nextView !== 'settings' && settingsDirty) {
      const discard = await appDialog.confirm({
        title: 'Sair sem salvar?',
        description: 'Existem alterações nas configurações que ainda não foram salvas.',
        confirmLabel: 'Descartar e sair',
        tone: 'danger',
      });
      if (!discard) return;
    }
    setView(nextView);
  };

  useEffect(() => {
    if (!showNotifications) return;
    const closeNotificationsOnOutsidePointer = (event: PointerEvent) => {
      if (!notificationRef.current?.contains(event.target as Node)) setShowNotifications(false);
    };
    document.addEventListener('pointerdown', closeNotificationsOnOutsidePointer);
    return () => document.removeEventListener('pointerdown', closeNotificationsOnOutsidePointer);
  }, [showNotifications]);

  useEffect(() => {
    if (!showWorkspaceMenu) return;
    const closeWorkspaceMenuOnOutsidePointer = (event: PointerEvent) => {
      if (!workspaceMenuRef.current?.contains(event.target as Node)) setShowWorkspaceMenu(false);
    };
    document.addEventListener('pointerdown', closeWorkspaceMenuOnOutsidePointer);
    return () => document.removeEventListener('pointerdown', closeWorkspaceMenuOnOutsidePointer);
  }, [showWorkspaceMenu]);

  useEffect(() => {
    if (!columnMenuId) return;
    const dismiss = (event: PointerEvent) => {
      if (!(event.target as Element).closest('.column-header')) setColumnMenuId(null);
    };
    const dismissOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setColumnMenuId(null);
    };
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('keydown', dismissOnEscape);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('keydown', dismissOnEscape);
    };
  }, [columnMenuId]);

  const createWorkspace = async (event: FormEvent) => {
    event.preventDefault();
    if (!supabase || creatingWorkspace) return;
    const workspaceName = workspaceDraft.trim();
    if (workspaceName.length < 2) return setWorkspaceDialogError('Digite um nome com pelo menos 2 caracteres.');
    setCreatingWorkspace(true);
    setWorkspaceDialogError(null);
    const { data: workspaceId, error: createError } = await supabase.rpc('create_workspace', { workspace_name: workspaceName });
    if (createError) {
      setWorkspaceDialogError(createError.message);
      setCreatingWorkspace(false);
      return;
    }
    await onWorkspacesChanged();
    if (workspaceId) onWorkspaceChange(workspaceId as string);
    setCreatingWorkspace(false);
    setShowCreateWorkspace(false);
    setWorkspaceDraft('');
  };

  const signOut = async () => {
    if (!supabase || signingOut) return;
    setSigningOut(true);
    const { error: signOutError } = await supabase.auth.signOut();
    if (signOutError) {
      setError(signOutError.message);
      setSigningOut(false);
      setShowLogoutConfirm(false);
    }
  };

  const loadBoard = useCallback(async (quiet = false) => {
    if (!supabase) return;
    const client = supabase;
    if (notificationWorkspaceRef.current !== workspace.id) {
      notificationWorkspaceRef.current = workspace.id;
      notificationLimitRef.current = 30;
      setHasMoreNotifications(false);
    }
    const requestId = beginBoardRequest();
    if (!quiet) setLoading(true);
    setError(null);

    const { data: boardRow, error: boardError } = await supabase
      .from('boards')
      .select('id, name, workspace_id')
      .eq('workspace_id', workspace.id)
      .order('created_at')
      .limit(1)
      .maybeSingle();

    if (!isLatestBoardRequest(requestId)) return;
    if (boardError || !boardRow) {
      setError(boardError?.message ?? 'Nenhum quadro foi encontrado neste espaço.');
      setSyncStatus(navigator.onLine ? 'error' : 'offline');
      setLoading(false);
      return;
    }

    const currentBoard = boardRow as Board;
    const [columnResult, taskResult, clientResult, membershipResult, notificationResult] = await Promise.all([
      fetchAllRows<BoardColumn>(async (from, to) => await client.from('columns').select('*').eq('board_id', currentBoard.id).order('position').range(from, to)),
      fetchAllRows<Task>(async (from, to) => await client.from('tasks').select('*').eq('board_id', currentBoard.id).is('archived_at', null).order('position').order('id').range(from, to)),
      fetchAllRows<Client>(async (from, to) => await client.from('clients').select('*').eq('workspace_id', workspace.id).order('name').range(from, to)),
      supabase.from('workspace_members').select('user_id, role').eq('workspace_id', workspace.id),
      supabase.from('notifications').select('*').eq('workspace_id', workspace.id).eq('user_id', user.id).order('created_at', { ascending: false }).limit(notificationLimitRef.current + 1),
    ]);

    const firstError = columnResult.error ?? taskResult.error ?? clientResult.error ?? membershipResult.error ?? notificationResult.error;
    if (!isLatestBoardRequest(requestId)) return;
    if (firstError) {
      setError(firstError.message);
      setSyncStatus(navigator.onLine ? 'error' : 'offline');
      setLoading(false);
      return;
    }

    const nextTasks = (taskResult.data ?? []) as Task[];
    const memberIds = (membershipResult.data ?? []).map((membership) => membership.user_id as string);
    const memberProfileResult = memberIds.length
      ? await supabase.rpc('get_workspace_member_profiles', { target_workspace: workspace.id })
      : { data: [], error: null };
    let memberProfiles = (memberProfileResult.data ?? []) as Array<{
      user_id: string;
      display_name: string;
      email: string | null;
      avatar_url: string | null;
      availability: MemberAvailability;
      specialty?: string;
      bio?: string;
    }>;
    if (memberProfileResult.error && memberIds.length) {
      const fallbackProfiles = await supabase.from('profiles').select('id, display_name, avatar_url').in('id', memberIds);
      if (!isLatestBoardRequest(requestId)) return;
      if (fallbackProfiles.error) {
        setError(fallbackProfiles.error.message);
        setSyncStatus(navigator.onLine ? 'error' : 'offline');
        setLoading(false);
        return;
      }
      memberProfiles = (fallbackProfiles.data ?? []).map((profile) => ({
        user_id: profile.id as string,
        display_name: profile.display_name as string,
        email: null,
        avatar_url: profile.avatar_url as string | null,
        availability: 'available',
        specialty: '',
        bio: '',
      }));
    }
    const profilesById = new Map(memberProfiles.map((profile) => [profile.user_id, profile]));
    const nextMembers = (membershipResult.data ?? []).map((membership) => ({
      user_id: membership.user_id as string,
      role: membership.role as WorkspaceMember['role'],
      display_name: profilesById.get(membership.user_id as string)?.display_name || 'Membro',
      email: profilesById.get(membership.user_id as string)?.email ?? undefined,
      avatar_url: profilesById.get(membership.user_id as string)?.avatar_url ?? null,
      availability: profilesById.get(membership.user_id as string)?.availability ?? 'available',
      specialty: profilesById.get(membership.user_id as string)?.specialty ?? '',
      bio: profilesById.get(membership.user_id as string)?.bio ?? '',
    }));
    let nextLinks: TaskLink[] = [];
    if (nextTasks.length) {
      // Archived attachments are loaded only when their task is opened.
      const taskIds = nextTasks.filter((task) => !task.archived_at).map((task) => task.id);
      for (let start = 0; start < taskIds.length; start += 100) {
        const taskIdBatch = taskIds.slice(start, start + 100);
        const linkResult = await fetchAllRows<TaskLink>(async (from, to) => await client
          .from('task_links')
          .select('*')
          .in('task_id', taskIdBatch)
          .order('created_at')
          .range(from, to));
        if (linkResult.error) {
          setError(linkResult.error.message);
          setSyncStatus(navigator.onLine ? 'error' : 'offline');
          setLoading(false);
          return;
        }
        nextLinks.push(...(linkResult.data ?? []));
      }
    }

    if (!isLatestBoardRequest(requestId)) return;

    setBoard(currentBoard);
    setColumns(columnResult.data ?? []);
    setTasks((current) => [...nextTasks, ...current.filter((task) => task.archived_at && task.board_id === currentBoard.id && !nextTasks.some((active) => active.id === task.id))]);
    setClients(clientResult.data ?? []);
    setMembers(nextMembers);
    setLinks(nextLinks);
    const nextNotifications = (notificationResult.data ?? []) as AppNotification[];
    setHasMoreNotifications(nextNotifications.length > notificationLimitRef.current);
    const visibleNotifications = nextNotifications.slice(0, notificationLimitRef.current);
    notificationsRef.current = visibleNotifications;
    setInboxNotifications(visibleNotifications);
    setLastSyncedAt(new Date().toISOString());
    if (navigator.onLine) setSyncStatus('connected');
    setLoading(false);
  }, [beginBoardRequest, isLatestBoardRequest, user.id, workspace.id]);

  const scheduleReload = useCallback(() => {
    if (reloadTimer.current) clearTimeout(reloadTimer.current);
    reloadTimer.current = setTimeout(() => void loadBoard(true), 180);
  }, [loadBoard]);

  const assignTask = useCallback(async (taskId: string, assigneeId: string | null) => {
    if (!supabase || !canManagePlanning) return false;
    const original = tasksRef.current.find((task) => task.id === taskId);
    if (!original) return false;
    const { data, error: assignmentError } = await supabase.from('tasks').update({ assignee_id: assigneeId }).eq('id', taskId).eq('updated_at', original.updated_at).select('id').maybeSingle();
    if (assignmentError || !data) {
      await loadBoard(true);
      setError(assignmentError?.message ?? 'A tarefa mudou em outra sessão. Confira o responsável e tente novamente.');
      return false;
    }
    await loadBoard(true);
    return true;
  }, [canManagePlanning, loadBoard]);

  useEffect(() => {
    void loadBoard();
    return cancelBoardRequests;
  }, [cancelBoardRequests, loadBoard]);

  // History is fetched only when requested or when a summary screen needs it.
  useEffect(() => {
    if (!supabase || !board || (!showCompletedTasks && view === 'board')) return;
    const client = supabase;
    let cancelled = false;
    setArchiveLoading(true);
    setArchiveError(null);
    void fetchAllRows<Task>(async (from, to) => await client.from('tasks').select('*').eq('board_id', board.id)
      .not('archived_at', 'is', null).order('archived_at', { ascending: false }).order('id').range(from, to))
      .then((result) => {
        if (cancelled) return;
        if (result.error) setArchiveError(result.error.message);
        else {
          setTasks((current) => [...current.filter((task) => !task.archived_at), ...(result.data ?? [])]);
          setArchiveLoadedBoardId(board.id);
        }
      }).catch(() => { if (!cancelled) setArchiveError('Não foi possível carregar o histórico.'); })
      .finally(() => { if (!cancelled) setArchiveLoading(false); });
    return () => { cancelled = true; };
  }, [board?.id, showCompletedTasks, view, archiveRetry]);

  useEffect(() => {
    if (!supabase) return;
    const client = supabase;
    const processAlerts = () => {
      if (navigator.onLine && document.visibilityState === 'visible') {
        void client.rpc('process_workspace_automation_alerts', { target_workspace: workspace.id });
      }
    };
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') processAlerts();
    };
    processAlerts();
    const timer = window.setInterval(processAlerts, 10 * 60_000);
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [workspace.id]);

  useEffect(() => {
    setProfileMemberId(null);
  }, [workspace.id]);

  useEffect(() => {
    if (!canManagePlanning && view === 'clients') setView('board');
  }, [canManagePlanning, view]);

  useEffect(() => {
    if (workspace.role !== 'owner' && view === 'finance') setView('board');
  }, [view, workspace.role]);

  useEffect(() => {
    if (!supabase) return;
    const realtimeClient = supabase;
    let channels: RealtimeChannel[] = [];
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let disposed = false;
    let generation = 0;
    let coreSubscribed = false;

    const removeChannels = () => {
      const previousChannels = channels;
      channels = [];
      previousChannels.forEach((channel) => void realtimeClient.removeChannel(channel));
    };

    const scheduleReconnect = () => {
      if (disposed || !navigator.onLine || reconnectTimer) return;
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connect();
      }, 2_000);
    };

    const noteRealtimeChange = () => {
      setLastSyncedAt(new Date().toISOString());
      setSyncStatus('connected');
    };

    const loadLinksForTask = async (taskId: string) => {
      const { data, error: linkError } = await realtimeClient
        .from('task_links')
        .select('*')
        .eq('task_id', taskId)
        .order('created_at');
      if (disposed || linkError) return;
      setLinks((current) => {
        const withoutTask = current.filter((link) => link.task_id !== taskId);
        return [...withoutTask, ...((data ?? []) as TaskLink[])];
      });
    };

    const connect = () => {
      if (disposed) return;
      generation += 1;
      const connectionGeneration = generation;
      coreSubscribed = false;
      setSyncStatus(navigator.onLine ? 'connecting' : 'offline');
      removeChannels();

      const channelName = (scope: string) => `editflow-${scope}:${workspace.id}:${user.id}:${generation}`;
      const subscribe = (channel: RealtimeChannel, core = false) => {
        channels.push(channel);
        channel.subscribe((status) => {
          if (disposed || connectionGeneration !== generation) return;
          if (core && status === 'SUBSCRIBED') {
            coreSubscribed = true;
            setSyncStatus('connected');
            scheduleReload();
          } else if (core && (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED')) {
            coreSubscribed = false;
            setSyncStatus(navigator.onLine ? 'error' : 'offline');
            scheduleReconnect();
          }
        });
      };

      subscribe(realtimeClient
        .channel(channelName('tasks'))
        .on('postgres_changes', { event: '*', schema: 'public', table: 'tasks', filter: `workspace_id=eq.${workspace.id}` }, (payload) => {
          const nextTask = payload.new as Partial<Task>;
          const previousTask = payload.old as Partial<Task>;
          setTasks((current) => mergeRealtimeRow(current, payload.eventType, nextTask, previousTask, (first, second) => Number(first.position) - Number(second.position)));
          if (payload.eventType === 'DELETE' && previousTask.id) {
            setLinks((current) => current.filter((link) => link.task_id !== previousTask.id));
          } else if (payload.eventType === 'INSERT' && nextTask.id) {
            void loadLinksForTask(nextTask.id);
          }
          noteRealtimeChange();
        }), true);

      subscribe(realtimeClient
        .channel(channelName('clients'))
        .on('postgres_changes', { event: '*', schema: 'public', table: 'clients', filter: `workspace_id=eq.${workspace.id}` }, (payload) => {
          setClients((current) => mergeRealtimeRow(current, payload.eventType, payload.new as Partial<Client>, payload.old as Partial<Client>, (first, second) => first.name.localeCompare(second.name, 'pt-BR')));
          noteRealtimeChange();
        }));

      subscribe(realtimeClient
        .channel(channelName('board-support'))
        .on('postgres_changes', { event: '*', schema: 'public', table: 'task_links' }, (payload) => {
          const nextLink = payload.new as Partial<TaskLink>;
          const previousLink = payload.old as Partial<TaskLink>;
          const taskId = nextLink.task_id ?? previousLink.task_id;
          const belongsToBoard = taskId ? tasksRef.current.some((task) => task.id === taskId) : payload.eventType === 'DELETE';
          if (!belongsToBoard) return;
          setLinks((current) => mergeRealtimeRow(current, payload.eventType, nextLink, previousLink, (first, second) => first.created_at.localeCompare(second.created_at)));
          noteRealtimeChange();
        })
        .on('postgres_changes', { event: '*', schema: 'public', table: 'columns' }, (payload) => {
          const nextColumn = payload.new as Partial<BoardColumn>;
          const previousColumn = payload.old as Partial<BoardColumn>;
          const belongsToBoard = nextColumn.board_id === boardRef.current?.id
            || columnsRef.current.some((column) => column.id === (nextColumn.id ?? previousColumn.id));
          if (!belongsToBoard) return;
          setColumns((current) => mergeRealtimeRow(current, payload.eventType, nextColumn, previousColumn, (first, second) => Number(first.position) - Number(second.position)));
          noteRealtimeChange();
        })
        .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'profiles' }, (payload) => {
          const profile = payload.new as { id?: string; display_name?: string; avatar_url?: string | null; specialty?: string; bio?: string };
          if (!profile.id || !membersRef.current.some((member) => member.user_id === profile.id)) return;
          setMembers((current) => current.map((member) => member.user_id === profile.id ? {
            ...member,
            display_name: profile.display_name ?? member.display_name,
            avatar_url: Object.prototype.hasOwnProperty.call(profile, 'avatar_url') ? profile.avatar_url ?? null : member.avatar_url,
            specialty: profile.specialty ?? member.specialty,
            bio: profile.bio ?? member.bio,
          } : member));
          noteRealtimeChange();
        }));

      subscribe(realtimeClient
        .channel(channelName('members'))
        .on('postgres_changes', { event: '*', schema: 'public', table: 'workspace_members', filter: `workspace_id=eq.${workspace.id}` }, () => { scheduleReload(); void onWorkspacesChanged(); }));

      subscribe(realtimeClient
        .channel(channelName('notifications'))
        .on('postgres_changes', { event: '*', schema: 'public', table: 'notifications', filter: `user_id=eq.${user.id}` }, (payload) => {
          const notification = payload.new as Partial<AppNotification>;
          const previousNotification = payload.old as Partial<AppNotification>;
          const targetWorkspace = notification.workspace_id ?? previousNotification.workspace_id;
          if (targetWorkspace === workspace.id) {
            const merged = mergeRealtimeRow(notificationsRef.current, payload.eventType, notification, previousNotification, (first, second) => second.created_at.localeCompare(first.created_at));
            setHasMoreNotifications((current) => current || merged.length > notificationLimitRef.current);
            const visibleNotifications = merged.slice(0, notificationLimitRef.current);
            notificationsRef.current = visibleNotifications;
            setInboxNotifications(visibleNotifications);
            noteRealtimeChange();
          }
          if (payload.eventType !== 'INSERT' || !notification.id || !notification.type || !notification.message || !notification.workspace_id) return;
          const insertedNotification = notification as AppNotification;
          void window.editflow.showNativeNotification({
            notificationId: insertedNotification.id,
            title: nativeNotificationTitle(insertedNotification.type),
            body: insertedNotification.message,
            taskId: insertedNotification.task_id,
            conversationId: insertedNotification.conversation_id,
            workspaceId: insertedNotification.workspace_id,
          });
          if (insertedNotification.workspace_id !== workspace.id) return;
          setLiveNotification(insertedNotification);
          if (notificationTimer.current) clearTimeout(notificationTimer.current);
          notificationTimer.current = setTimeout(() => setLiveNotification(null), 6500);
        }));
    };

    const handleOnline = () => { connect(); scheduleReload(); };
    const handleOffline = () => setSyncStatus('offline');
    const handleFocus = () => {
      scheduleReload();
      if (!coreSubscribed && navigator.onLine) connect();
    };
    connect();
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    window.addEventListener('focus', handleFocus);
    const reconciliationTimer = window.setInterval(() => {
      if (navigator.onLine && document.visibilityState === 'visible') scheduleReload();
    }, 45_000);

    return () => {
      disposed = true;
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('focus', handleFocus);
      window.clearInterval(reconciliationTimer);
      if (reconnectTimer) clearTimeout(reconnectTimer);
      removeChannels();
      if (reloadTimer.current) clearTimeout(reloadTimer.current);
      if (notificationTimer.current) clearTimeout(notificationTimer.current);
    };
  }, [onWorkspacesChanged, scheduleReload, user.id, workspace.id]);

  useEffect(() => {
    if (!supabase) return;
    const realtimeClient = supabase;
    let lastActivity: 'active' | 'away' | null = null;
    let disposed = false;
    const presenceChannel = realtimeClient.channel(`editflow-presence:${workspace.id}`, {
      config: { presence: { key: user.id } },
    });

    const readPresence = () => {
      const presenceState = presenceChannel.presenceState() as unknown as Record<string, Array<{ activity?: string }>>;
      const nextPresence: Record<string, 'active' | 'away'> = {};
      for (const [memberId, sessions] of Object.entries(presenceState)) {
        if (sessions.some((session) => session.activity === 'active')) nextPresence[memberId] = 'active';
        else if (sessions.length) nextPresence[memberId] = 'away';
      }
      setPresenceActivity(nextPresence);
      setPresenceReady(true);
    };

    const publishActivity = async (force = false) => {
      if (disposed) return;
      const activity = await window.editflow.getUserActivity();
      if (!force && activity === lastActivity) return;
      lastActivity = activity;
      await presenceChannel.track({ user_id: user.id, activity, changed_at: new Date().toISOString() });
    };

    presenceChannel
      .on('presence', { event: 'sync' }, readPresence)
      .on('presence', { event: 'join' }, readPresence)
      .on('presence', { event: 'leave' }, readPresence)
      .subscribe((status) => {
        if (status === 'SUBSCRIBED') void publishActivity(true);
      });

    const activityTimer = window.setInterval(() => void publishActivity(), 15_000);
    const handleVisibility = () => { if (document.visibilityState === 'visible') void publishActivity(); };
    document.addEventListener('visibilitychange', handleVisibility);

    return () => {
      disposed = true;
      window.clearInterval(activityTimer);
      document.removeEventListener('visibilitychange', handleVisibility);
      setPresenceActivity({});
      setPresenceReady(false);
      void presenceChannel.untrack().finally(() => realtimeClient.removeChannel(presenceChannel));
    };
  }, [user.id, workspace.id]);

  const liveMembers = useMemo(() => members.map((member) => {
    if (!presenceReady) return member;
    const activity = presenceActivity[member.user_id];
    const availability: MemberAvailability = !activity
      ? 'offline'
      : activity === 'away'
        ? 'away'
        : tasks.some((task) => task.assignee_id === member.user_id && !task.completed_at)
          ? 'busy'
          : 'available';
    return { ...member, availability };
  }), [members, presenceActivity, presenceReady, tasks]);
  const currentUserMember = liveMembers.find((member) => member.user_id === user.id);
  const completionColumn = columns.find((column) => column.is_completion) ?? columns.at(-1) ?? null;

  const filteredTasks = useMemo(() => {
    const term = normalizeText(search.trim());
    const activeTasks = tasks.filter((task) => !task.archived_at && matchesTaskFilter(task, quickFilter));
    if (!term) return activeTasks;
    return activeTasks.filter((task) => {
      const client = clients.find((item) => item.id === task.client_id);
      const assignee = liveMembers.find((item) => item.user_id === task.assignee_id);
      return normalizeText(`${task.title} ${task.description} ${client?.name ?? ''} ${assignee?.display_name ?? ''}`).includes(term);
    });
  }, [clients, liveMembers, search, tasks, quickFilter]);

  const tasksByColumn = useMemo(() => {
    const grouped = new Map<string, Task[]>();
    columns.forEach((column) => grouped.set(column.id, []));
    filteredTasks
      .slice()
      .sort((first, second) => Number(first.position) - Number(second.position))
      .forEach((task) => grouped.get(task.column_id)?.push(task));
    return grouped;
  }, [columns, filteredTasks]);

  const moveTask = async (taskId: string, targetColumnId: string, beforeTaskId: string | null) => {
    if (!supabase || !board || movementBusy.current) return;
    const moving = tasksRef.current.find((item) => item.id === taskId);
    if (!moving || moving.archived_at || beforeTaskId === taskId) return;
    const siblings = tasksRef.current.filter((item) => !item.archived_at && item.column_id === moving.column_id)
      .sort((a, b) => Number(a.position) - Number(b.position) || a.id.localeCompare(b.id));
    const previousNext = siblings[siblings.findIndex((item) => item.id === taskId) + 1]?.id ?? null;
    movementBusy.current = true;
    setMovingTask(true);
    setError(null);
    try {
      const { data, error: moveError } = await supabase.rpc('move_task_safely', {
        target_task: taskId, target_column: targetColumnId, before_task: beforeTaskId, expected_updated_at: moving.updated_at,
      });
      if (moveError) throw moveError;
      const saved = data as Task;
      tasksRef.current = tasksRef.current.map((item) => item.id === taskId ? saved : item);
      setTasks(tasksRef.current);
      setUndoMove({ task: saved, columnId: moving.column_id, beforeId: previousNext });
    } catch (moveError) {
      await loadBoard(true);
      setError(readErrorMessage(moveError, 'Não foi possível mover a tarefa.'));
    } finally {
      movementBusy.current = false;
      setMovingTask(false);
    }
  };

  const undoTaskMove = async () => {
    if (!supabase || !undoMove || movementBusy.current) return;
    movementBusy.current = true;
    setMovingTask(true);
    try {
      const { error: undoError } = await supabase.rpc('move_task_safely', {
        target_task: undoMove.task.id, target_column: undoMove.columnId,
        before_task: undoMove.beforeId, expected_updated_at: undoMove.task.updated_at,
      });
      if (undoError) throw undoError;
      await loadBoard(true);
      setUndoMove(null);
    } catch (undoError) { setError(readErrorMessage(undoError, 'Não foi possível desfazer.')); }
    finally { movementBusy.current = false; setMovingTask(false); }
  };

  useEffect(() => {
    if (!undoMove) return;
    const timer = window.setTimeout(() => setUndoMove(null), 15_000);
    return () => window.clearTimeout(timer);
  }, [undoMove]);

  const archiveCompletedTasks = async () => {
    if (!supabase || !board || !completionColumn || !canManagePlanning || archivingCompletedTasks) return;
    const completedCount = tasks.filter((task) => (
      task.column_id === completionColumn.id
      && task.completed_at
      && !task.archived_at
    )).length;
    if (!completedCount) return;

    const confirmed = await appDialog.confirm({
      title: 'Limpar a coluna de finalizados?',
      description: `${completedCount} ${completedCount === 1 ? 'tarefa será arquivada' : 'tarefas serão arquivadas'} e continuará disponível no histórico, sem alterar ganhos, links ou comentários.`,
      confirmLabel: 'Arquivar finalizados',
    });
    if (!confirmed) return;

    setArchivingCompletedTasks(true);
    const { error: archiveError } = await supabase.rpc('archive_completed_tasks', { target_board: board.id });
    if (archiveError) setError(archiveError.message);
    else await loadBoard(true);
    setArchivingCompletedTasks(false);
  };

  const restoreCompletedTask = async (task: Task) => {
    if (!supabase || !canManagePlanning || restoringTaskId) return;
    setRestoringTaskId(task.id);
    const { error: restoreError } = await supabase.rpc('restore_completed_task', { target_task: task.id });
    if (restoreError) setError(restoreError.message);
    else await loadBoard(true);
    setRestoringTaskId(null);
  };

  const finishTaskDrag = () => {
    setDropColumnId(null);
    setTaskDropTarget(null);
    setDraggedTaskId(null);
  };

  const handleColumnTaskDrop = (event: DragEvent, columnId: string) => {
    event.preventDefault();
    const taskId = event.dataTransfer.getData('text/editflow-task') || draggedTaskId;
    finishTaskDrag();
    if (taskId) void moveTask(taskId, columnId, null);
  };

  const handleTaskDrop = (event: DragEvent, targetTask: Task, edge: 'before' | 'after') => {
    event.preventDefault();
    event.stopPropagation();
    const taskId = event.dataTransfer.getData('text/editflow-task') || draggedTaskId;
    const columnTasks = tasks
      .filter((item) => !item.archived_at && item.column_id === targetTask.column_id && item.id !== taskId)
      .sort((first, second) => Number(first.position) - Number(second.position));
    const targetIndex = columnTasks.findIndex((item) => item.id === targetTask.id);
    const beforeTaskId = edge === 'before'
      ? targetTask.id
      : columnTasks[targetIndex + 1]?.id ?? null;
    finishTaskDrag();
    if (taskId) void moveTask(taskId, targetTask.column_id, beforeTaskId);
  };

  const reorderColumn = async (columnId: string, targetColumnId: string, edge: 'before' | 'after') => {
    if (!supabase || !board || !canManagePlanning || columnId === targetColumnId) return;
    const originalColumns = columns;
    const movingColumn = originalColumns.find((column) => column.id === columnId);
    if (!movingColumn) return;
    const nextColumns = originalColumns.filter((column) => column.id !== columnId);
    const targetIndex = nextColumns.findIndex((column) => column.id === targetColumnId);
    if (targetIndex < 0) return;
    nextColumns.splice(targetIndex + (edge === 'after' ? 1 : 0), 0, movingColumn);
    if (nextColumns.at(-1)?.id !== completionColumn?.id) {
      setError('Mantenha Finalizados na última posição para preservar o histórico.');
      return;
    }
    const positionedColumns = nextColumns.map((column, index) => ({ ...column, position: (index + 1) * 1000 }));
    setColumns(positionedColumns);
    setError(null);
    const { error: reorderError } = await supabase.rpc('reorder_columns', {
      target_board: board.id,
      ordered_column_ids: positionedColumns.map((column) => column.id),
    });
    if (reorderError) {
      setColumns(originalColumns);
      setError(reorderError.message);
      await loadBoard(true);
    }
  };

  const finishColumnDrag = () => {
    setDraggedColumnId(null);
    setColumnDropTarget(null);
  };

  const deadlineNotifications = useMemo(() => tasks
    .filter((task) => isVisibleDeadline(task))
    .map((task) => ({ task, distance: taskDeadlineDistance(task)! }))
    .sort((a, b) => a.distance - b.distance), [tasks]);

  const unreadNotifications = inboxNotifications.filter((notification) => !notification.read_at);

  const openTaskById = useCallback(async (taskId: string) => {
    if (!supabase) return;
    const { data, error: taskError } = await supabase.from('tasks').select('*').eq('id', taskId).eq('workspace_id', workspace.id).maybeSingle();
    if (taskError || !data) { setError(taskError?.message ?? 'Tarefa removida ou sem acesso.'); return; }
    const found = data as Task;
    setTasks((current) => [...current.filter((task) => task.id !== found.id), found]);
    setView('board');
    setEditor({ mode: 'edit', task: found });
  }, [workspace.id]);

  const openInboxNotification = async (notification: AppNotification) => {
    if (notification.conversation_id) {
      setChatRequest({ token: Date.now(), conversationId: notification.conversation_id });
    }
    if (notification.type === 'invite_accepted') {
      setView('team');
    }
    if (notification.task_id) await openTaskById(notification.task_id);
    setShowNotifications(false);
    if (!supabase || notification.read_at) return;
    const readAt = new Date().toISOString();
    setInboxNotifications((current) => current.map((item) => item.id === notification.id ? { ...item, read_at: readAt } : item));
    const { error: readError } = await supabase.from('notifications').update({ read_at: readAt }).eq('id', notification.id);
    if (readError) {
      setInboxNotifications((current) => current.map((item) => item.id === notification.id ? { ...item, read_at: null } : item));
      setError(readError.message);
    }
  };

  const markAllNotificationsRead = async () => {
    if (!supabase || !unreadNotifications.length) return;
    const readAt = new Date().toISOString();
    const previousNotifications = inboxNotifications;
    setInboxNotifications((current) => current.map((item) => ({ ...item, read_at: item.read_at ?? readAt })));
    const { error: readError } = await supabase.from('notifications').update({ read_at: readAt }).eq('workspace_id', workspace.id).eq('user_id', user.id).is('read_at', null);
    if (readError) {
      setInboxNotifications(previousNotifications);
      setError(readError.message);
    }
  };

  const loadMoreNotifications = async () => {
    notificationLimitRef.current += 30;
    await loadBoard(true);
  };

  useEffect(() => window.editflow.onNativeNotificationClicked((target) => {
    if (target.workspaceId !== workspace.id) {
      window.sessionStorage.setItem('editflow:pending-notification', JSON.stringify(target));
      onWorkspaceChange(target.workspaceId);
      return;
    }

    const notification = inboxNotifications.find((item) => item.id === target.notificationId);
    if (notification) {
      void openInboxNotification(notification);
      return;
    }

    if (target.conversationId) {
      setChatRequest({ token: Date.now(), conversationId: target.conversationId });
      return;
    }

    if (target.taskId) void openTaskById(target.taskId);
  }), [inboxNotifications, onWorkspaceChange, openTaskById, workspace.id]);

  useEffect(() => {
    const storedTarget = window.sessionStorage.getItem('editflow:pending-notification');
    if (!storedTarget) return;

    try {
      const target = JSON.parse(storedTarget) as EditFlowNativeNotificationTarget;
      if (target.workspaceId !== workspace.id) return;
      if (target.conversationId) {
        window.sessionStorage.removeItem('editflow:pending-notification');
        setChatRequest({ token: Date.now(), conversationId: target.conversationId });
        return;
      }
      if (loading) return;
      window.sessionStorage.removeItem('editflow:pending-notification');
      if (target.taskId) void openTaskById(target.taskId);
    } catch {
      window.sessionStorage.removeItem('editflow:pending-notification');
    }
  }, [loading, openTaskById, workspace.id]);

  useEffect(() => {
    if (!startupAction || loading) return;
    if (startupAction.kind === 'home') {
      setView('home');
      onStartupActionHandled();
      return;
    }
    if (startupAction.kind === 'board') {
      setView('board');
      onStartupActionHandled();
      return;
    }
    if (startupAction.kind === 'notifications') {
      setShowNotifications(true);
      onStartupActionHandled();
      return;
    }
    if (startupAction.kind === 'task') {
      void openTaskById(startupAction.taskId);
    }
    onStartupActionHandled();
  }, [loading, onStartupActionHandled, openTaskById, startupAction]);

  if (loading) {
    return <main className="app-loading"><LoaderCircle className="spinner" size={26} /></main>;
  }

  return (
    <main className="dashboard-shell">
      <aside className="app-sidebar">
        <div className="sidebar-brand"><span className="sidebar-logo"><img src={editflowMark} alt="" /></span><span>EditFlow</span></div>

        <div className="workspace-switcher" ref={workspaceMenuRef}>
          <button type="button" className="workspace-switcher-trigger" aria-expanded={showWorkspaceMenu} onClick={() => setShowWorkspaceMenu((show) => !show)}>
            <span className="workspace-avatar">{workspace.name.slice(0, 1).toUpperCase()}</span>
            <span className="workspace-trigger-copy"><strong>{workspace.name}</strong><small>{roleLabel(workspace.role)}</small></span>
            <ChevronDown className={showWorkspaceMenu ? 'open' : ''} size={15} />
          </button>
          {showWorkspaceMenu ? <div className="workspace-switcher-menu">
            <strong>ESPAÇOS DE TRABALHO</strong>
            {workspaces.map((item) => <button type="button" className={item.id === workspace.id ? 'selected' : ''} key={item.id} onClick={() => { onWorkspaceChange(item.id); setShowWorkspaceMenu(false); }}><span className="workspace-menu-avatar">{item.name.slice(0,1).toUpperCase()}</span><span><b>{item.name}</b><small>{roleLabel(item.role)}</small></span>{item.id === workspace.id ? <CheckCircle2 size={14} /> : null}</button>)}
            <button type="button" className="workspace-create-button" onClick={() => { setShowWorkspaceMenu(false); setWorkspaceDialogError(null); setShowCreateWorkspace(true); }}><span><Plus size={15} /></span><span><b>Criar nova equipe</b><small>Configurar outro espaço</small></span></button>
          </div> : null}
        </div>

        <nav className="sidebar-nav" aria-label="Navegação principal">
          <button className={`nav-item ${view === 'home' ? 'active' : ''}`} onClick={() => void navigateTo('home')}><BriefcaseBusiness size={18} /><span>Meu trabalho</span></button>
          <button className={`nav-item ${view === 'board' ? 'active' : ''}`} onClick={() => void navigateTo('board')}><LayoutDashboard size={18} /><span>Produção</span></button>
          <button className={`nav-item management-toggle ${managementOpen || ['clients','team','finance','reports'].includes(view) ? 'active' : ''}`} type="button" aria-expanded={managementOpen} aria-controls="management-nav" onClick={() => setManagementOpen((open) => !open)} title="Gestão"><Users size={18} /><span>Gestão</span><ChevronDown className={managementOpen ? 'open' : ''} size={15} /></button>
          {managementOpen ? <div id="management-nav" className="management-nav">
            <button className={`nav-item management-child ${view === 'team' ? 'active' : ''}`} onClick={() => void navigateTo('team')} title="Membros"><Users size={17} /><span>Membros</span><small>{liveMembers.length}</small></button>
            {canManagePlanning ? <button className={`nav-item management-child ${view === 'clients' ? 'active' : ''}`} onClick={() => void navigateTo('clients')} title="Clientes"><Users size={17} /><span>Clientes</span><small>{clients.length}</small></button> : null}
            {workspace.role === 'owner' ? <button className={`nav-item management-child ${view === 'finance' ? 'active' : ''}`} onClick={() => void navigateTo('finance')} title="Ganhos"><WalletCards size={17} /><span>Ganhos</span></button> : null}
            <button className={`nav-item management-child ${view === 'reports' ? 'active' : ''}`} onClick={() => void navigateTo('reports')} title="Relatórios"><FileBarChart2 size={17} /><span>Relatórios</span></button>
          </div> : null}
        </nav>

        <div className="sidebar-spacer" />
        <button type="button" className={`sync-pill ${syncStatus}`} onClick={scheduleReload} title={syncStatusTitle(syncStatus, lastSyncedAt)}>
          {syncStatus === 'offline' || syncStatus === 'error' ? <WifiOff size={14} /> : <Wifi size={14} />}
          <span>{syncLabel(syncStatus)}</span>
        </button>
        <button className={`nav-item ${view === 'settings' ? 'active' : ''}`} onClick={() => openSettings('general')}><Settings size={18} /><span>Configurações</span></button>
        <div className="account-row">
          <button type="button" className="account-profile-button" onClick={() => openSettings('profile')} title="Abrir meu perfil">
            <span className="user-avatar">{currentUserMember?.avatar_url ? <img src={currentUserMember.avatar_url} alt="Sua foto de perfil" /> : (user.email?.[0] ?? 'U').toUpperCase()}</span>
            <span className="account-copy"><strong>{currentUserMember?.display_name || user.user_metadata.full_name || 'Minha conta'}</strong><small>{user.email}</small></span>
          </button>
          <button type="button" className="account-logout-button" onClick={() => setShowLogoutConfirm(true)} title="Sair da conta" aria-label="Sair da conta"><LogOut size={16} /></button>
        </div>
      </aside>

      <section className="dashboard-main">
        <header className="dashboard-header">
          <div>
            <p>ESPAÇO DE TRABALHO</p>
            <h1>{view === 'home' ? 'Meu trabalho' : view === 'board' ? board?.name ?? 'Produção' : view === 'clients' ? 'Clientes' : view === 'team' ? 'Membros' : view === 'finance' ? 'Ganhos' : view === 'reports' ? 'Relatórios' : 'Configurações'}</h1>
          </div>
          <div className="header-actions">
            <div className="notification-wrap" ref={notificationRef}>
              <button className={`round-action ${unreadNotifications.length || deadlineNotifications.length ? 'has-notifications' : ''}`} aria-label="Notificações" onClick={() => setShowNotifications((show) => !show)}><Bell size={19} />{unreadNotifications.length ? <i /> : null}</button>
              {showNotifications ? (
                <NotificationsMenu
                  notifications={inboxNotifications}
                  deadlines={deadlineNotifications}
                  members={members}
                  onOpenNotification={(notification) => void openInboxNotification(notification)}
                  onOpenDeadline={(task) => { setView('board'); setEditor({ mode: 'edit', task }); setShowNotifications(false); }}
                  onMarkAllRead={() => void markAllNotificationsRead()}
                  hasMore={hasMoreNotifications}
                  onLoadMore={() => void loadMoreNotifications()}
                  onOpenSettings={() => { setShowNotifications(false); openSettings('application'); }}
                />
              ) : null}
            </div>
            {view === 'board' && canManagePlanning ? <button className="new-task-button" onClick={() => setEditor({ mode: 'new', task: null, columnId: columns[0]?.id })}><Plus size={18} />Nova tarefa</button> : null}
          </div>
        </header>

        {view === 'board' ? <div className="board-toolbar">
          <label className="board-search"><Search size={17} /><input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Buscar trabalhos ou clientes..." /></label>
          <div className="production-view-switcher" role="group" aria-label="Visualização da produção">
            <button type="button" className={productionView === 'kanban' ? 'active' : ''} aria-pressed={productionView === 'kanban'} onClick={() => changeProductionView('kanban')}><Columns3 size={14} /><span>Quadro</span></button>
            <button type="button" className={productionView === 'list' ? 'active' : ''} aria-pressed={productionView === 'list'} onClick={() => changeProductionView('list')}><ListIcon size={14} /><span>Lista</span></button>
            <button type="button" className={productionView === 'calendar' ? 'active' : ''} aria-pressed={productionView === 'calendar'} onClick={() => changeProductionView('calendar')}><CalendarDays size={14} /><span>Calendário</span></button>
          </div>
          <div className="board-toolbar-actions">
            <span className="task-total">{filteredTasks.length} {filteredTasks.length === 1 ? 'trabalho' : 'trabalhos'}</span>
            {canManagePlanning ? <button className="new-column-button" onClick={() => setCreatingColumn(true)}><Columns3 size={16} />Nova coluna</button> : <span className="editor-scope-label">Somente tarefas atribuídas a você</span>}
          </div>
        </div> : null}

        {view === 'board' ? <nav className="board-quick-filters" aria-label="Filtros de tarefas">
          {([['all','Todas'],['overdue','Atrasadas'],['today','Entrega hoje'],['unassigned','Sem responsável'],['urgent','Urgentes'],['blocked','Bloqueadas']] as const).map(([value,label]) => <button type="button" key={value} aria-pressed={quickFilter === value} className={quickFilter === value ? 'active' : ''} onClick={() => setQuickFilter(value)}>{label}</button>)}
          {movingTask ? <span role="status"><LoaderCircle size={14} className="spin" />Salvando movimento…</span> : null}
        </nav> : null}
        {undoMove ? <div className="board-undo" role="status"><span>Tarefa movida: {undoMove.task.title}</span><button type="button" disabled={movingTask} onClick={() => void undoTaskMove()}>Desfazer</button><button type="button" aria-label="Dispensar aviso" onClick={() => setUndoMove(null)}><X size={14} /></button></div> : null}
        {error ? <div className="board-error"><span>{error}</span><button onClick={() => void loadBoard()}>Tentar novamente</button></div> : null}

        {view === 'home' ? <MyWorkView
          workspace={workspace}
          currentUserId={user.id}
          displayName={currentUserMember?.display_name || String(user.user_metadata.full_name ?? '') || user.email || 'Você'}
          tasks={tasks}
          columns={columns}
          clients={clients}
          members={liveMembers}
          notifications={inboxNotifications}
          onOpenTask={(task) => { setView('board'); setEditor({ mode: 'edit', task }); }}
          onOpenNotification={(notification) => void openInboxNotification(notification)}
          onOpenBoard={() => setView('board')}
          onOpenTeam={() => setView('team')}
          onOpenFinance={() => setView('finance')}
          onOpenNotifications={() => setShowNotifications(true)}
          onCreateTask={() => setEditor({ mode: 'new', task: null, columnId: columns[0]?.id })}
        /> : null}

        {view === 'board' && productionView === 'kanban' ? <div className="kanban-board production-view-enter" key="kanban">
          {columns.map((column) => {
            const columnTasks = tasksByColumn.get(column.id) ?? [];
            const isCompletionColumn = column.id === completionColumn?.id;
            const workInColumn = tasks.filter((task) => !task.archived_at && !task.completed_at && task.column_id === column.id).length;
            const activeCompletedCount = isCompletionColumn
              ? tasks.filter((task) => task.column_id === column.id && task.completed_at && !task.archived_at).length
              : 0;
            const visibleColumnTasks = isCompletionColumn
              ? columnTasks.slice().sort((first, second) => completedTaskTime(second) - completedTaskTime(first)).slice(0, 10)
              : columnTasks.slice(0, columnDisplayLimits[column.id] ?? 50);
            return (
              <section
                className={`kanban-column ${dropColumnId === column.id ? 'drop-active' : ''} ${columnDropTarget?.columnId === column.id ? `column-drop-${columnDropTarget.edge}` : ''}`}
                key={column.id}
                onDragOver={(event) => {
                  event.preventDefault();
                  if (event.dataTransfer.types.includes('text/editflow-column')) {
                    const bounds = event.currentTarget.getBoundingClientRect();
                    setColumnDropTarget({ columnId: column.id, edge: event.clientX < bounds.left + bounds.width / 2 ? 'before' : 'after' });
                    setDropColumnId(null);
                  } else {
                    setDropColumnId(column.id);
                  }
                }}
                onDragLeave={(event) => {
                  if (!event.currentTarget.contains(event.relatedTarget as Node)) {
                    setDropColumnId(null);
                    setColumnDropTarget(null);
                  }
                }}
                onDrop={(event) => {
                  const sourceColumnId = event.dataTransfer.getData('text/editflow-column') || draggedColumnId;
                  if (sourceColumnId) {
                    event.preventDefault();
                    const bounds = event.currentTarget.getBoundingClientRect();
                    const edge = event.clientX < bounds.left + bounds.width / 2 ? 'before' : 'after';
                    finishColumnDrag();
                    void reorderColumn(sourceColumnId, column.id, edge);
                    return;
                  }
                  handleColumnTaskDrop(event, column.id);
                }}
              >
                <header className="column-header">
                  {canManagePlanning && !column.is_completion ? <button
                    className="column-drag-handle"
                    draggable
                    title="Arrastar coluna"
                    aria-label={`Reordenar ${column.name}`}
                    onDragStart={(event) => {
                      event.dataTransfer.effectAllowed = 'move';
                      event.dataTransfer.setData('text/editflow-column', column.id);
                      setDraggedColumnId(column.id);
                    }}
                    onDragEnd={finishColumnDrag}
                  ><GripVertical size={15} /></button> : null}
                  <span className="column-dot" style={{ background: column.color ?? '#8b8fa3' }} />
                  <h2>{column.name}</h2>
                  <span className="column-count">{columnTasks.length}</span>
                  {column.wip_limit ? <span className={`column-wip ${workInColumn > column.wip_limit ? 'exceeded' : ''}`} title="Total ativo / limite sugerido; não bloqueia movimentações">{workInColumn}/{column.wip_limit}</span> : null}
                  {canManagePlanning ? <button aria-label={`Opções de ${column.name}`} onClick={() => setColumnMenuId((current) => current === column.id ? null : column.id)}><MoreHorizontal size={17} /></button> : null}
                  {canManagePlanning && columnMenuId === column.id ? (
                    <div className="column-menu">
                      <button onClick={() => { setEditingColumn(column); setColumnMenuId(null); }}>Editar e gerenciar</button>
                    </div>
                  ) : null}
                </header>

                <div className="column-cards">
                  {isCompletionColumn && columnTasks.length > 10 ? <small className="completed-visible-note">Mostrando os 10 mais recentes de {columnTasks.length}</small> : null}
                  {visibleColumnTasks.map((task) => (
                    <TaskCard
                      key={task.id}
                      task={task}
                      column={column}
                      completedVariant={isCompletionColumn}
                      progressPercent={Math.round(((columns.findIndex((item) => item.id === column.id) + 1) / Math.max(columns.length, 1)) * 100)}
                      client={clients.find((client) => client.id === task.client_id)}
                      assignee={liveMembers.find((member) => member.user_id === task.assignee_id)}
                      members={liveMembers}
                      canAssign={canManagePlanning}
                      taskLinks={links.filter((link) => link.task_id === task.id)}
                      onOpen={() => setEditor({ mode: 'edit', task })}
                      onOpenProfile={(memberId) => setProfileMemberId(memberId)}
                      onAssign={(assigneeId) => assignTask(task.id, assigneeId)}
                      onDragStart={(event) => {
                        event.dataTransfer.effectAllowed = 'move';
                        event.dataTransfer.setData('text/editflow-task', task.id);
                        setDraggedTaskId(task.id);
                      }}
                      onDragEnd={finishTaskDrag}
                      onDragOver={(event) => {
                        if (!draggedTaskId && !event.dataTransfer.types.includes('text/editflow-task')) return;
                        event.preventDefault();
                        event.stopPropagation();
                        const bounds = event.currentTarget.getBoundingClientRect();
                        setTaskDropTarget({ taskId: task.id, edge: event.clientY < bounds.top + bounds.height / 2 ? 'before' : 'after' });
                      }}
                      onDrop={(event) => {
                        const bounds = event.currentTarget.getBoundingClientRect();
                        handleTaskDrop(event, task, event.clientY < bounds.top + bounds.height / 2 ? 'before' : 'after');
                      }}
                      dragging={draggedTaskId === task.id}
                      dropEdge={taskDropTarget?.taskId === task.id ? taskDropTarget.edge : null}
                      dragEnabled={!movingTask}
                    />
                  ))}
                  {!columnTasks.length ? <div className="empty-column">Arraste uma tarefa para cá</div> : null}
                  {!isCompletionColumn && visibleColumnTasks.length < columnTasks.length ? <button className="column-add" type="button" onClick={() => setColumnDisplayLimits((current) => ({ ...current, [column.id]: (current[column.id] ?? 50) + 50 }))}>Mostrar mais ({columnTasks.length - visibleColumnTasks.length})</button> : null}
                </div>

                {isCompletionColumn ? (
                  <div className="completed-column-actions">
                    <button className="column-add" type="button" onClick={() => setShowCompletedTasks(true)}>Ver histórico de finalizados</button>
                    {canManagePlanning && activeCompletedCount ? (
                      <button className="column-add" type="button" disabled={archivingCompletedTasks} onClick={() => void archiveCompletedTasks()}>
                        {archivingCompletedTasks ? <LoaderCircle className="spin" size={14} /> : <Archive size={14} />}
                        Limpar coluna
                      </button>
                    ) : null}
                  </div>
                ) : null}

                {canManagePlanning && column.id === columns[0]?.id ? <button className="column-add" onClick={() => setEditor({ mode: 'new', task: null, columnId: column.id })}><Plus size={16} />Adicionar tarefa</button> : null}
              </section>
            );
          })}
        </div> : null}
        {view === 'board' && productionView === 'list' ? (
          <ProductionList
            key="list"
            columns={columns}
            tasksByColumn={tasksByColumn}
            clients={clients}
            members={liveMembers}
            onOpenTask={(task) => setEditor({ mode: 'edit', task })}
            onOpenProfile={setProfileMemberId}
            onMoveTask={(task, columnId) => moveTask(task.id, columnId, null)}
          />
        ) : null}
        {view === 'board' && productionView === 'calendar' ? (
          <ProductionCalendar
            key="calendar"
            tasks={filteredTasks}
            columns={columns}
            clients={clients}
            onOpenTask={(task) => setEditor({ mode: 'edit', task })}
          />
        ) : null}
        {view === 'clients' && canManagePlanning ? <ClientsView workspace={workspace} clients={clients} tasks={tasks} onChanged={() => loadBoard(true)} /> : null}
        {view === 'team' ? <TeamView userId={user.id} workspace={workspace} members={liveMembers} clients={clients} tasks={tasks} onChanged={() => loadBoard(true)} onMemberProfile={setProfileMemberId} onMemberTasks={(member) => { setSearch(member.display_name); setView('board'); }} /> : null}
        {view === 'reports' ? archiveError ? <div className="board-error"><span>{archiveError}</span><button onClick={() => setArchiveRetry((current) => current + 1)}>Recarregar histórico</button></div> : archiveLoading || archiveLoadedBoardId !== board?.id ? <p className="production-report-loading" role="status">Carregando histórico de produção…</p> : <ProductionReportsView workspace={workspace} currentUserId={user.id} tasks={tasks} clients={clients} members={liveMembers} completionColumnId={completionColumn?.id ?? null} onOpenTask={(task) => setEditor({ mode: 'edit', task })} /> : null}
        {view === 'finance' && workspace.role === 'owner' ? archiveLoading ? <p role="status">Carregando histórico de produção…</p> : archiveError ? <div className="board-error"><span>{archiveError}</span><button onClick={() => setArchiveRetry((current) => current + 1)}>Recarregar histórico</button></div> : <FinanceView workspace={workspace} clients={clients} members={liveMembers} tasks={tasks} /> : null}
        {view === 'settings' ? <SettingsView user={user} workspace={workspace} tasks={tasks} currentAvailability={currentUserMember?.availability ?? 'offline'} requestedTab={settingsNavigation.tab} requestedTabToken={settingsNavigation.token} onDirtyChange={setSettingsDirty} onWorkspacesChanged={onWorkspacesChanged} onProfileChanged={async (profile) => {
          if (profile) setMembers((current) => current.map((member) => member.user_id === user.id ? {
            ...member,
            ...('displayName' in profile ? { display_name: profile.displayName } : {}),
            ...('avatarUrl' in profile ? { avatar_url: profile.avatarUrl } : {}),
          } : member));
          await loadBoard(true);
        }} /> : null}
      </section>

      {editor && board && columns[0] ? (
        <TaskEditor
          key={`${editor.mode}:${editor.task?.id ?? editor.columnId ?? 'new'}`}
          mode={editor.mode}
          task={editor.task}
          latestTask={editor.task ? tasks.find((task) => task.id === editor.task?.id) ?? null : null}
          board={board}
          firstColumn={columns.find((column) => column.id === editor.columnId) ?? columns[0]}
          workspace={workspace}
          clients={clients}
          members={liveMembers}
          columns={columns}
          links={editor.task ? links.filter((link) => link.task_id === editor.task?.id) : []}
          userId={user.id}
          canManagePlanning={canManagePlanning}
          onClose={() => setEditor(null)}
          onChanged={async () => { await loadBoard(true); setEditor(null); }}
          onLinksChanged={async () => { await loadBoard(true); }}
        />
      ) : null}
        {showCompletedTasks && completionColumn ? (
        <CompletedTasksModal
          loading={archiveLoading}
          error={archiveError}
          onRetry={() => setArchiveRetry((current) => current + 1)}
          tasks={tasks.filter((task) => task.completed_at || task.archived_at)}
          clients={clients}
          canRestore={canManagePlanning}
          restoringTaskId={restoringTaskId}
          onClose={() => setShowCompletedTasks(false)}
          onOpenTask={(task) => { setShowCompletedTasks(false); setEditor({ mode: 'edit', task }); }}
          onRestore={(task) => void restoreCompletedTask(task)}
        />
      ) : null}
      {profileMemberId && liveMembers.find((member) => member.user_id === profileMemberId) ? (
        <MemberProfilePanel
          member={liveMembers.find((member) => member.user_id === profileMemberId)!}
          currentUserId={user.id}
          workspace={workspace}
          tasks={tasks}
          columns={columns}
          clients={clients}
          canManage={canManagePlanning}
          onClose={() => setProfileMemberId(null)}
          onMessage={(memberId) => { setProfileMemberId(null); setChatRequest({ token: Date.now(), memberId }); }}
          onOpenTask={(task) => { setProfileMemberId(null); setView('board'); setEditor({ mode: 'edit', task }); }}
          onChanged={async () => { await loadBoard(true); await onWorkspacesChanged(); }}
          onRemoved={async () => { setProfileMemberId(null); await loadBoard(true); await onWorkspacesChanged(); }}
        />
      ) : null}
      {editingColumn && canManagePlanning ? (
        <ColumnEditor
          column={editingColumn}
          boardId={editingColumn.board_id}
          canConfigureAutomations={workspace.role === 'owner'}
          initialPosition={editingColumn.position}
          taskCount={tasks.filter((task) => task.column_id === editingColumn.id).length}
          totalColumns={columns.length}
          onClose={() => setEditingColumn(null)}
          onChanged={async () => { await loadBoard(true); setEditingColumn(null); }}
        />
      ) : null}
      {creatingColumn && board && canManagePlanning ? (
        <ColumnEditor
          column={null}
          boardId={board.id}
          canConfigureAutomations={workspace.role === 'owner'}
          initialPosition={Math.max(0, ...columns.map((column) => Number(column.position))) + 1000}
          taskCount={0}
          totalColumns={columns.length}
          onClose={() => setCreatingColumn(false)}
          onChanged={async () => { await loadBoard(true); setCreatingColumn(false); }}
        />
      ) : null}
      <ChatPanel
        workspace={workspace}
        currentUserId={user.id}
        members={liveMembers}
        request={chatRequest}
        onRequestHandled={handleChatRequestHandled}
        onOpenProfile={setProfileMemberId}
      />
      {liveNotification ? (
        <aside className="live-notification" role="status" aria-live="polite">
          <span className="live-notification-icon"><Bell size={18} /></span>
          <button className="live-notification-copy" onClick={() => { void openInboxNotification(liveNotification); setLiveNotification(null); }}>
            <strong>Nova notificação</strong>
            <small>{liveNotification.message}</small>
          </button>
          <button className="live-notification-close" aria-label="Fechar notificação" onClick={() => setLiveNotification(null)}><X size={16} /></button>
        </aside>
      ) : null}
      {showCreateWorkspace ? <div className="app-dialog-backdrop" onPointerDown={(event) => { if (event.target === event.currentTarget && !creatingWorkspace) setShowCreateWorkspace(false); }}>
        <section className="app-dialog workspace-create-dialog" role="dialog" aria-modal="true" aria-labelledby="create-workspace-title">
          <header><span className="app-dialog-icon"><Plus size={20} /></span><div><p>NOVO ESPAÇO</p><h2 id="create-workspace-title">Criar outra equipe</h2><small>Um novo quadro de produção será configurado automaticamente.</small></div></header>
          <form onSubmit={(event) => void createWorkspace(event)}>
            <label><span>Nome da equipe ou empresa</span><input autoFocus value={workspaceDraft} onChange={(event) => setWorkspaceDraft(event.target.value)} placeholder="Ex.: Novo estúdio" maxLength={80} disabled={creatingWorkspace} /></label>
            {workspaceDialogError ? <div className="app-dialog-error">{workspaceDialogError}</div> : null}
            <footer><button type="button" className="app-dialog-cancel" disabled={creatingWorkspace} onClick={() => setShowCreateWorkspace(false)}>Cancelar</button><button type="submit" className="app-dialog-confirm" disabled={creatingWorkspace || workspaceDraft.trim().length < 2}>{creatingWorkspace ? <LoaderCircle className="spinner" size={15} /> : <Plus size={15} />}Criar equipe</button></footer>
          </form>
        </section>
      </div> : null}
      {showLogoutConfirm ? <div className="app-dialog-backdrop" onPointerDown={(event) => { if (event.target === event.currentTarget && !signingOut) setShowLogoutConfirm(false); }}>
        <section className="app-dialog logout-dialog" role="alertdialog" aria-modal="true" aria-labelledby="logout-title" aria-describedby="logout-description">
          <header><span className="app-dialog-icon danger"><LogOut size={20} /></span><div><p>CONFIRMAR SAÍDA</p><h2 id="logout-title">Sair do EditFlow?</h2><small id="logout-description">Você precisará entrar novamente para acessar suas equipes.</small></div></header>
          <footer><button type="button" className="app-dialog-cancel" autoFocus disabled={signingOut} onClick={() => setShowLogoutConfirm(false)}>Cancelar</button><button type="button" className="app-dialog-confirm danger" disabled={signingOut} onClick={() => void signOut()}>{signingOut ? <LoaderCircle className="spinner" size={15} /> : <LogOut size={15} />}Sim, sair</button></footer>
        </section>
      </div> : null}
      {appDialog.host}
    </main>
  );
}

function ColumnEditor({
  column,
  boardId,
  canConfigureAutomations,
  initialPosition,
  taskCount,
  totalColumns,
  onClose,
  onChanged,
}: {
  column: BoardColumn | null;
  boardId: string;
  canConfigureAutomations: boolean;
  initialPosition: number;
  taskCount: number;
  totalColumns: number;
  onClose: () => void;
  onChanged: () => Promise<void>;
}) {
  const [name, setName] = useState(column?.name ?? 'Nova etapa');
  const [color, setColor] = useState(column?.color ?? '#8b8fa3');
  const [registerWorkStart, setRegisterWorkStart] = useState(column?.automation_register_start ?? false);
  const [clientReview, setClientReview] = useState(column?.automation_client_review ?? false);
  const [requiredLinkCategory, setRequiredLinkCategory] = useState<TaskLinkCategory | ''>(column?.automation_required_link_category ?? '');
  const [notifyAdmins, setNotifyAdmins] = useState(column?.automation_notify_admins ?? false);
  const [inactivityDays, setInactivityDays] = useState<number | ''>(column?.automation_inactivity_days ?? '');
  const [wipLimit, setWipLimit] = useState<number | ''>(column?.wip_limit ?? '');
  const [saving, setSaving] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dialogRef = useDialogFocus<HTMLElement>(true, onClose, !saving);

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!supabase || !name.trim()) return setError('Digite um nome para a coluna.');
    setSaving(true);
    setError(null);
    const result = column
      ? await supabase.rpc('update_column_configuration_v3', {
          target_column: column.id,
          column_name: name.trim(),
          column_color: color,
          register_work_start: registerWorkStart,
          required_link_category: requiredLinkCategory || null,
          notify_admins_on_entry: notifyAdmins,
          inactivity_days: inactivityDays === '' ? null : inactivityDays,
          task_limit: wipLimit === '' ? null : wipLimit,
          client_review: clientReview,
        })
      : await supabase.from('columns').insert({ board_id: boardId, name: name.trim(), color, position: initialPosition });
    setSaving(false);
    if (result.error) return setError(result.error.message);
    await onChanged();
  };

  const remove = async () => {
    if (!supabase || !column) return;
    if (taskCount) return setError(`Mova as ${taskCount} tarefas desta coluna antes de excluí-la.`);
    if (totalColumns === 1) return setError('O quadro precisa ter pelo menos uma coluna.');
    if (!confirmingDelete) return setConfirmingDelete(true);
    setSaving(true);
    const { error: deleteError } = await supabase.from('columns').delete().eq('id', column.id);
    setSaving(false);
    if (deleteError) return setError(deleteError.message);
    await onChanged();
  };

  return (
    <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget && !saving) onClose(); }}>
      <section ref={dialogRef} tabIndex={-1} className="column-editor-modal" role="dialog" aria-modal="true" aria-label={column ? 'Editar coluna' : 'Criar coluna'}>
        <header><div><p>CONFIGURAÇÃO DA COLUNA</p><h2>{column ? 'Editar coluna' : 'Criar coluna'}</h2></div><button disabled={saving} onClick={onClose} aria-label="Fechar"><X size={19} /></button></header>
        <form onSubmit={save}>
          <label><span>Nome</span><input value={name} onChange={(event) => setName(event.target.value)} maxLength={80} autoFocus /></label>
          <fieldset><legend>Cor</legend><div className="color-palette">{columnColors.map((option) => <button type="button" key={option} className={color === option ? 'selected' : ''} style={{ background: option }} onClick={() => setColor(option)} aria-label={`Usar cor ${option}`}>{color === option ? '✓' : ''}</button>)}</div></fieldset>
          <div className="column-preview"><i style={{ background: color }} /><span>{name || 'Nome da coluna'}</span></div>
          {column && canConfigureAutomations ? (
            <section className="column-automation-panel">
              <header><span><Sparkles size={16} /></span><div><strong>Automações desta etapa</strong><small>Estas regras valem somente para este quadro.</small></div></header>
              {!column.is_completion ? <label className="column-automation-field"><span>Limite sugerido de tarefas</span><input type="number" min="1" max="1000" value={wipLimit} onChange={(event) => setWipLimit(event.target.value ? Number(event.target.value) : '')} placeholder="Sem limite" /><small>Mostra um aviso ao ultrapassar; não bloqueia o trabalho.</small></label> : null}
              <label className="column-automation-toggle">
                <input type="checkbox" checked={registerWorkStart} onChange={(event) => setRegisterWorkStart(event.target.checked)} />
                <span><b>Registrar início do trabalho</b><small>Grava a primeira entrada nesta etapa, sem alterar prazo ou responsável.</small></span>
              </label>
              {!column.is_completion ? <label className="column-automation-toggle">
                <input type="checkbox" checked={clientReview} onChange={(event) => setClientReview(event.target.checked)} />
                <span><b>Envio para revisão do cliente</b><small>Registra o primeiro envio e se ocorreu no prazo. Alterações e reenvios não reiniciam o atraso nem alteram o prazo. Não conclui a tarefa nem gera ganhos. Vale para as próximas entradas nesta etapa; datas avaliadas no horário de Brasília.</small></span>
              </label> : null}
              <label className="column-automation-field">
                <span><Link2 size={14} />Exigir link antes de entrar</span>
                <select value={requiredLinkCategory} onChange={(event) => setRequiredLinkCategory(event.target.value as TaskLinkCategory | '')}>
                  <option value="">Nenhum link obrigatório</option>
                  <option value="download">Download</option>
                  <option value="briefing">Briefing</option>
                  <option value="reference">Referência</option>
                  <option value="review">Revisão</option>
                  <option value="delivery">Entrega</option>
                </select>
              </label>
              <label className="column-automation-toggle">
                <input type="checkbox" checked={notifyAdmins} onChange={(event) => setNotifyAdmins(event.target.checked)} />
                <span><b>Avisar administradores ao entrar</b><small>Útil para etapas de revisão e aprovação.</small></span>
              </label>
              <label className="column-automation-field">
                <span><CalendarClock size={14} />Alertar se ficar sem atividade</span>
                <select value={inactivityDays} onChange={(event) => setInactivityDays(event.target.value ? Number(event.target.value) : '')}>
                  <option value="">Não alertar</option>
                  <option value="1">Após 1 dia</option>
                  <option value="2">Após 2 dias</option>
                  <option value="3">Após 3 dias</option>
                  <option value="5">Após 5 dias</option>
                  <option value="7">Após 7 dias</option>
                  <option value="14">Após 14 dias</option>
                </select>
              </label>
              {column.is_completion ? <div className="column-completion-note"><CheckCircle2 size={15} /><span><b>Conclusão automática ativa</b><small>Ao entrar aqui, a tarefa é finalizada e o ganho do cliente é calculado.</small></span></div> : null}
            </section>
          ) : column && hasColumnAutomations(column) ? (
            <div className="column-automation-readonly"><Sparkles size={15} /><span><strong>Esta etapa possui automações</strong><small>Somente o proprietário pode alterá-las.</small></span></div>
          ) : null}
          {error ? <div className="panel-error">{error}</div> : null}
          <button className="primary-button column-save" type="submit" disabled={saving}>{saving ? <LoaderCircle className="spinner" size={16} /> : null}{column ? 'Salvar coluna' : 'Criar coluna'}</button>
        </form>
        {column ? <div className="column-danger-zone"><div><strong>Excluir coluna</strong><small>{taskCount ? `${taskCount} tarefas precisam ser movidas antes.` : 'Esta ação não pode ser desfeita.'}</small></div><button onClick={() => void remove()} disabled={saving || taskCount > 0}>{confirmingDelete ? 'Confirmar exclusão' : 'Excluir'}</button></div> : null}
      </section>
    </div>
  );
}

function ProductionList({
  columns,
  tasksByColumn,
  clients,
  members,
  onOpenTask,
  onOpenProfile,
  onMoveTask,
}: {
  columns: BoardColumn[];
  tasksByColumn: Map<string, Task[]>;
  clients: Client[];
  members: WorkspaceMember[];
  onOpenTask: (task: Task) => void;
  onOpenProfile: (memberId: string) => void;
  onMoveTask: (task: Task, columnId: string) => Promise<void>;
}) {
  const groups = columns
    .map((column) => ({ column, tasks: tasksByColumn.get(column.id) ?? [] }))
    .filter((group) => group.tasks.length);

  if (!groups.length) {
    return <div className="production-view-empty production-view-enter"><Search size={23} /><strong>Nenhuma tarefa encontrada</strong><small>Altere sua busca para visualizar outros trabalhos.</small></div>;
  }

  return (
    <div className="production-list-view production-view-enter">
      <div className="production-list-heading" aria-hidden="true"><span>Tarefa, cliente e prazo</span><span>Responsável</span><span>Etapa</span></div>
      {groups.map(({ column, tasks: columnTasks }) => (
        <section className="production-list-group" key={column.id}>
          <header><i style={{ background: column.color ?? '#8b8fa3' }} /><h2>{column.name}</h2><span>{columnTasks.length}</span></header>
          <div>
            {columnTasks.map((task) => {
              const client = clients.find((item) => item.id === task.client_id);
              const assignee = members.find((item) => item.user_id === task.assignee_id);
              const countdown = taskCountdown(task, Boolean(task.completed_at), column?.automation_client_review);
              return (
                <article
                  className={`production-list-row ${task.completed_at ? 'completed' : ''}`}
                  style={{ '--production-accent': column.color ?? '#8b8fa3' } as CSSProperties}
                  key={task.id}
                >
                  <button type="button" className="production-list-main" onClick={() => onOpenTask(task)}>
                    <span className="production-list-client-avatar">{client?.youtube_thumbnail_url ? <img src={client.youtube_thumbnail_url} alt="" /> : (client?.name ?? task.title).slice(0,1).toUpperCase()}</span>
                    <span className="production-list-copy"><strong>{task.title}</strong><small>{client?.name ?? 'Sem cliente'}{task.content_type === 'short' ? ' · Short' : ''}</small></span>
                    <span className={`production-list-priority ${task.priority}`}>{priorityLabel(task.priority)}</span>
                    <span className={`production-list-due ${countdown.state}`} title={deliveryLabel(task) ?? undefined}>{task.first_sent_at ? countdown.label : task.due_at ? formatCardDate(task.due_at) : countdown.label}</span>
                  </button>
                  {assignee ? <button type="button" className="production-list-assignee" onClick={() => onOpenProfile(assignee.user_id)} title={`Abrir perfil de ${assignee.display_name}`}>{assignee.avatar_url ? <img src={assignee.avatar_url} alt="" /> : <i>{memberInitials(assignee.display_name)}</i>}<span>{assignee.display_name}</span></button> : <span className="production-list-assignee empty"><i>?</i><span>Sem responsável</span></span>}
                  <label className="production-list-stage"><span className="sr-only">Etapa de {task.title}</span><select value={task.column_id} onChange={(event) => void onMoveTask(task, event.target.value)}>{columns.map((option) => <option value={option.id} key={option.id}>{option.name}</option>)}</select></label>
                </article>
              );
            })}
          </div>
        </section>
      ))}
    </div>
  );
}

function ProductionCalendar({
  tasks,
  columns,
  clients,
  onOpenTask,
}: {
  tasks: Task[];
  columns: BoardColumn[];
  clients: Client[];
  onOpenTask: (task: Task) => void;
}) {
  const [visibleMonth, setVisibleMonth] = useState(() => {
    const today = new Date();
    return new Date(today.getFullYear(), today.getMonth(), 1);
  });
  const todayKey = localDayKey(new Date());
  const firstDay = new Date(visibleMonth.getFullYear(), visibleMonth.getMonth(), 1);
  const gridStart = new Date(firstDay);
  gridStart.setDate(gridStart.getDate() - ((firstDay.getDay() + 6) % 7));
  const calendarDays = Array.from({ length: 42 }, (_, index) => {
    const day = new Date(gridStart);
    day.setDate(gridStart.getDate() + index);
    return day;
  });
  const tasksByDay = new Map<string, Task[]>();
  tasks.filter((task) => task.due_at).forEach((task) => {
    const key = localDayKey(new Date(task.due_at!));
    tasksByDay.set(key, [...(tasksByDay.get(key) ?? []), task]);
  });
  tasksByDay.forEach((items) => items.sort((left, right) => Number(left.position) - Number(right.position)));
  const unscheduled = tasks.filter((task) => !task.due_at && !task.completed_at);
  const monthLabel = new Intl.DateTimeFormat('pt-BR', { month: 'long', year: 'numeric' }).format(visibleMonth);
  const changeMonth = (offset: number) => setVisibleMonth((current) => new Date(current.getFullYear(), current.getMonth() + offset, 1));
  const goToToday = () => {
    const today = new Date();
    setVisibleMonth(new Date(today.getFullYear(), today.getMonth(), 1));
  };

  return (
    <div className="production-calendar-view production-view-enter">
      <header className="production-calendar-header">
        <div><span><CalendarDays size={17} /></span><div><strong>{monthLabel}</strong><small>{tasks.filter((task) => task.due_at && localDayKey(new Date(task.due_at)).slice(0,7) === localDayKey(visibleMonth).slice(0,7)).length} entregas neste mês</small></div></div>
        <nav aria-label="Navegar entre os meses"><button type="button" onClick={() => changeMonth(-1)} aria-label="Mês anterior"><ChevronLeft size={16} /></button><button type="button" className="calendar-today-button" onClick={goToToday}>Hoje</button><button type="button" onClick={() => changeMonth(1)} aria-label="Próximo mês"><ChevronRight size={16} /></button></nav>
      </header>
      <div className="production-calendar-scroll">
        <div className="production-calendar-weekdays" aria-hidden="true">{['SEG','TER','QUA','QUI','SEX','SÁB','DOM'].map((day) => <span key={day}>{day}</span>)}</div>
        <div className="production-calendar-grid">
          {calendarDays.map((day) => {
            const dayKey = localDayKey(day);
            const dayTasks = tasksByDay.get(dayKey) ?? [];
            const outside = day.getMonth() !== visibleMonth.getMonth();
            return (
              <article className={`production-calendar-day ${outside ? 'outside' : ''} ${dayKey === todayKey ? 'today' : ''}`} key={dayKey}>
                <header><span>{day.getDate()}</span>{dayTasks.length ? <small>{dayTasks.length}</small> : null}</header>
                <div>
                  {dayTasks.map((task) => {
                    const column = columns.find((item) => item.id === task.column_id);
                    const client = clients.find((item) => item.id === task.client_id);
                    return <button type="button" className={task.completed_at ? 'completed' : ''} style={{ '--production-accent': column?.color ?? '#8b8fa3' } as CSSProperties} onClick={() => onOpenTask(task)} title={`${task.title} · ${column?.name ?? 'Etapa'}`} key={task.id}><i /><span><strong>{task.title}</strong><small>{client?.name ?? column?.name ?? 'Sem cliente'}</small></span>{task.completed_at ? <CheckCircle2 size={11} /> : null}</button>;
                  })}
                </div>
              </article>
            );
          })}
        </div>
        {unscheduled.length ? <section className="production-calendar-unscheduled"><header><CalendarClock size={15} /><div><strong>Sem prazo definido</strong><small>{unscheduled.length} {unscheduled.length === 1 ? 'tarefa precisa' : 'tarefas precisam'} de uma data</small></div></header><div>{unscheduled.map((task) => <button type="button" onClick={() => onOpenTask(task)} key={task.id}><span>{task.title}</span><small>{clients.find((client) => client.id === task.client_id)?.name ?? 'Sem cliente'}</small></button>)}</div></section> : null}
      </div>
    </div>
  );
}

function TaskCard({
  task,
  column,
  completedVariant,
  progressPercent,
  client,
  assignee,
  members,
  canAssign,
  taskLinks,
  onOpen,
  onOpenProfile,
  onAssign,
  onDragStart,
  onDragEnd,
  onDragOver,
  onDrop,
  dragging,
  dropEdge,
  dragEnabled,
}: {
  task: Task;
  column: BoardColumn;
  completedVariant: boolean;
  progressPercent: number;
  client?: Client;
  assignee?: WorkspaceMember;
  members: WorkspaceMember[];
  canAssign: boolean;
  taskLinks: TaskLink[];
  onOpen: () => void;
  onOpenProfile: (memberId: string) => void;
  onAssign: (memberId: string | null) => Promise<boolean>;
  onDragStart: (event: DragEvent<HTMLDivElement>) => void;
  onDragEnd: () => void;
  onDragOver: (event: DragEvent<HTMLDivElement>) => void;
  onDrop: (event: DragEvent<HTMLDivElement>) => void;
  dragging: boolean;
  dropEdge: 'before' | 'after' | null;
  dragEnabled: boolean;
}) {
  const [showLinks, setShowLinks] = useState(false);
  const [showAssignees, setShowAssignees] = useState(false);
  const [assigning, setAssigning] = useState(false);
  const assigneePickerRef = useRef<HTMLDivElement>(null);
  const assigneeButtonRef = useRef<HTMLButtonElement>(null);
  const assigneePopoverRef = useDialogFocus<HTMLElement>(showAssignees, () => setShowAssignees(false), !assigning);
  const [assigneePopoverStyle, setAssigneePopoverStyle] = useState<CSSProperties | null>(null);
  const taskFinished = completedVariant || Boolean(task.completed_at);
  const countdown = taskCountdown(task, taskFinished, column.automation_client_review);
  const subtitle = client?.name || task.description || priorityLabel(task.priority);
  const downloadLinks = taskLinks.filter((link) => link.category === 'download');
  const cardStyle = {
    '--task-accent': column.color ?? '#01c3a8',
    '--task-progress': `${Math.max(0, Math.min(100, progressPercent))}%`,
  } as CSSProperties;

  const handleMainClick = () => {
    setShowLinks(false);
    setShowAssignees(false);
    onOpen();
  };

  useEffect(() => {
    if (!showAssignees) return;
    const positionAssigneePopover = () => {
      const anchor = assigneeButtonRef.current;
      if (!anchor) return;
      const rect = anchor.getBoundingClientRect();
      const width = 210;
      const gap = 8;
      const viewportPadding = 12;
      const availableAbove = rect.top - gap - viewportPadding;
      const availableBelow = window.innerHeight - rect.bottom - gap - viewportPadding;
      const openAbove = availableAbove >= 150 || availableAbove >= availableBelow;
      const maxHeight = Math.max(110, Math.min(250, openAbove ? availableAbove : availableBelow));
      const left = Math.min(
        window.innerWidth - width - viewportPadding,
        Math.max(viewportPadding, rect.left - 68),
      );
      const top = openAbove
        ? Math.max(viewportPadding, rect.top - gap - maxHeight)
        : Math.min(window.innerHeight - viewportPadding - maxHeight, rect.bottom + gap);

      setAssigneePopoverStyle({ left, top, width, maxHeight });
    };
    const closeAssigneesOnOutsidePointer = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!assigneePickerRef.current?.contains(target) && !assigneePopoverRef.current?.contains(target)) {
        setShowAssignees(false);
      }
    };
    positionAssigneePopover();
    document.addEventListener('pointerdown', closeAssigneesOnOutsidePointer);
    window.addEventListener('resize', positionAssigneePopover);
    window.addEventListener('scroll', positionAssigneePopover, true);
    return () => {
      document.removeEventListener('pointerdown', closeAssigneesOnOutsidePointer);
      window.removeEventListener('resize', positionAssigneePopover);
      window.removeEventListener('scroll', positionAssigneePopover, true);
    };
  }, [showAssignees]);

  const chooseAssignee = async (memberId: string | null) => {
    if (assigning) return;
    setAssigning(true);
    const saved = await onAssign(memberId);
    setAssigning(false);
    if (saved) setShowAssignees(false);
  };

  const handleLinksClick = async () => {
    setShowAssignees(false);
    if (taskLinks.length === 1) {
      await window.editflow.openExternal(taskLinks[0].url);
      return;
    }
    setShowLinks(true);
  };

  if (completedVariant) {
    return (
      <div
        className={`task-card completed-compact ${dragging ? 'dragging' : ''} ${dropEdge ? `task-drop-${dropEdge}` : ''}`}
        style={cardStyle}
        draggable={dragEnabled}
        onDragStart={onDragStart}
        onDragEnd={onDragEnd}
        onDragOver={onDragOver}
        onDrop={onDrop}
      >
        <button type="button" className="completed-card-open" onClick={handleMainClick} aria-label={`Abrir detalhes de ${task.title}`}>
          <span><strong>{task.title}</strong><small>{client?.name ?? 'Sem cliente'}</small></span>
          <CheckCircle2 size={18} />
        </button>
      </div>
    );
  }

  return <>
    <div
      className={`task-card compact ${dragging ? 'dragging' : ''} ${dropEdge ? `task-drop-${dropEdge}` : ''}`}
      style={cardStyle}
      draggable={dragEnabled}
      onDragStart={onDragStart}
      onDragEnd={onDragEnd}
      onDragOver={onDragOver}
      onDrop={onDrop}
    >
      <button
        type="button"
        className="task-card-open"
        onClick={handleMainClick}
        aria-label={`Abrir detalhes de ${task.title}`}
      >
        <span className="task-card-surface">
          <span className="task-card-top">
            <span className="task-card-date">{task.due_at ? formatCardDate(task.due_at) : 'SEM PRAZO'}</span>
            {task.content_type === 'short' ? <span className="card-format-short"><Smartphone size={11} />Short</span> : null}
          </span>
          <span className="task-card-title-block">
            <strong title={task.title}>{task.title}</strong>
            <small>{subtitle}</small>
          </span>
          <span className="task-progress-copy"><strong>Etapa do fluxo</strong><small>{column.name}</small></span>
          {task.priority === 'urgent' || task.priority === 'high' ? <span className={`card-priority ${task.priority}`}>{priorityLabel(task.priority)}</span> : null}
          {task.blocked_reason ? <span className="card-blocked" title={task.blocked_reason}><AlertTriangle size={12} />{task.blocked_reason}</span> : null}
          <span className="task-progress-track"><i /></span>
        </span>
      </button>
      <span className="task-card-footer">
        <span className="task-card-people">
          {assignee ? (
            <button
              type="button"
              className="task-card-avatar"
              title={`Ver perfil de ${assignee.display_name}`}
              aria-label={`Ver perfil de ${assignee.display_name}`}
              onClick={() => { setShowLinks(false); onOpenProfile(assignee.user_id); }}
            >{assignee.avatar_url ? <img src={assignee.avatar_url} alt="" /> : memberInitials(assignee.display_name)}</button>
          ) : <span className="task-card-avatar empty" title="Sem responsável">?</span>}
          {taskLinks.length ? (
            <button
              type="button"
              className="task-card-download"
              title={taskLinks.length === 1 ? `Abrir ${taskLinks[0].label}` : `Ver os ${taskLinks.length} links da tarefa`}
              aria-label={taskLinks.length === 1 ? `Abrir ${taskLinks[0].label}` : `Ver links da tarefa`}
              onClick={() => void handleLinksClick()}
            >{downloadLinks.length ? <Download size={11} /> : <Link2 size={11} />}{taskLinks.length > 1 ? taskLinks.length : null}</button>
          ) : null}
          {canAssign ? <div className="task-assignee-picker" ref={assigneePickerRef}>
            <button ref={assigneeButtonRef} type="button" className={`task-card-add-person ${showAssignees ? 'active' : ''}`} title={assignee ? 'Trocar responsável' : 'Definir responsável'} aria-label={assignee ? 'Trocar responsável' : 'Definir responsável'} onClick={() => { setShowLinks(false); setShowAssignees((show) => !show); }}><Plus size={11} /></button>
          </div> : null}
        </span>
        <span className={`task-card-countdown ${countdown.state}`} title={deliveryLabel(task) ?? undefined}>{taskFinished ? <CheckCircle2 size={11} /> : null}{countdown.label}</span>
      </span>
    </div>
    {showLinks && taskLinks.length > 1 ? createPortal(
      <TaskLinksModal taskTitle={task.title} links={taskLinks} onClose={() => setShowLinks(false)} />,
      document.body,
    ) : null}
    {showAssignees && assigneePopoverStyle ? createPortal(
      <aside ref={assigneePopoverRef} tabIndex={-1} role="dialog" aria-modal="true" className="task-assignee-popover task-assignee-popover-portal" style={assigneePopoverStyle} aria-label="Escolher responsável">
        <strong>RESPONSÁVEL</strong>
        <button type="button" className={!task.assignee_id ? 'selected' : ''} disabled={assigning} onClick={() => void chooseAssignee(null)}><span className="task-assignee-avatar empty">?</span><span><b>Sem responsável</b><small>Deixar a tarefa livre</small></span></button>
        {members.map((member) => <button type="button" className={task.assignee_id === member.user_id ? 'selected' : ''} disabled={assigning} key={member.user_id} onClick={() => void chooseAssignee(member.user_id)}><span className="task-assignee-avatar">{member.avatar_url ? <img src={member.avatar_url} alt="" /> : memberInitials(member.display_name)}</span><span><b>{member.display_name}</b><small>{availabilityLabel(member.availability)}</small></span></button>)}
      </aside>,
      document.body,
    ) : null}
  </>;
}

function TaskLinksModal({ taskTitle, links, onClose }: { taskTitle: string; links: TaskLink[]; onClose: () => void }) {
  const dialogRef = useDialogFocus<HTMLElement>(true, onClose);
  const categoryOrder: TaskLinkCategory[] = ['download', 'review', 'delivery', 'briefing', 'reference'];
  const groupedLinks = categoryOrder
    .map((category) => ({ category, links: links.filter((link) => link.category === category) }))
    .filter((group) => group.links.length);

  return (
    <div className="task-links-backdrop" onPointerDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <section ref={dialogRef} tabIndex={-1} className="task-links-modal" role="dialog" aria-modal="true" aria-labelledby="task-links-title">
        <header>
          <span><Link2 size={18} /></span>
          <div><p>LINKS DA TAREFA</p><h2 id="task-links-title">{taskTitle}</h2><small>{links.length} {links.length === 1 ? 'link disponível' : 'links disponíveis'}</small></div>
          <button type="button" onClick={onClose} aria-label="Fechar links"><X size={18} /></button>
        </header>
        <div className="task-links-groups">
          {groupedLinks.map((group) => (
            <section key={group.category}>
              <h3>{linkCategoryLabel(group.category)} <small>{group.links.length}</small></h3>
              <div>
                {group.links.map((link) => (
                  <button type="button" key={link.id} onClick={() => { onClose(); void window.editflow.openExternal(link.url); }}>
                    <span className={`task-link-modal-icon ${link.category}`}>{link.category === 'download' ? <Download size={14} /> : <Link2 size={14} />}</span>
                    <span><strong>{link.label}</strong><small>{shortHost(link.url)}</small></span>
                    <ExternalLink size={13} />
                  </button>
                ))}
              </div>
            </section>
          ))}
        </div>
      </section>
    </div>
  );
}

function CompletedTasksModal({
  loading,
  error,
  onRetry,
  tasks,
  clients,
  canRestore,
  restoringTaskId,
  onClose,
  onOpenTask,
  onRestore,
}: {
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  tasks: Task[];
  clients: Client[];
  canRestore: boolean;
  restoringTaskId: string | null;
  onClose: () => void;
  onOpenTask: (task: Task) => void;
  onRestore: (task: Task) => void;
}) {
  const [searchTerm, setSearchTerm] = useState('');
  const [clientId, setClientId] = useState('');
  const [month, setMonth] = useState('');
  const [archiveFilter, setArchiveFilter] = useState<'all' | 'board' | 'archived'>('all');
  const [visibleLimit, setVisibleLimit] = useState(60);
  useEffect(() => { setVisibleLimit(60); }, [archiveFilter, searchTerm, clientId, month]);
  const dialogRef = useDialogFocus<HTMLElement>(true, onClose);
  const archivedCount = tasks.filter((task) => task.archived_at).length;
  const boardCount = tasks.length - archivedCount;
  const clientById = useMemo(() => new Map(clients.map((client) => [client.id, client])), [clients]);
  const availableClients = useMemo(() => clients
    .filter((client) => tasks.some((task) => task.client_id === client.id))
    .sort((first, second) => first.name.localeCompare(second.name, 'pt-BR')), [clients, tasks]);
  const availableMonths = useMemo(() => Array.from(new Set(tasks.map(completedTaskMonth))).sort().reverse(), [tasks]);
  const filteredCompletedTasks = useMemo(() => {
    const normalizedSearch = normalizeText(searchTerm.trim());
    return tasks
      .filter((task) => archiveFilter === 'all'
        || (archiveFilter === 'archived' ? Boolean(task.archived_at) : !task.archived_at))
      .filter((task) => !clientId || task.client_id === clientId)
      .filter((task) => !month || completedTaskMonth(task) === month)
      .filter((task) => {
        if (!normalizedSearch) return true;
        const client = task.client_id ? clientById.get(task.client_id) : null;
        return normalizeText(`${task.title} ${client?.name ?? ''}`).includes(normalizedSearch);
      })
      .sort((first, second) => completedTaskTime(second) - completedTaskTime(first));
  }, [archiveFilter, clientById, clientId, month, searchTerm, tasks]);
  const groupedTasks = useMemo(() => {
    const groups = new Map<string, Task[]>();
    filteredCompletedTasks.slice(0, visibleLimit).forEach((task) => {
      const key = completedTaskMonth(task);
      groups.set(key, [...(groups.get(key) ?? []), task]);
    });
    return Array.from(groups.entries());
  }, [filteredCompletedTasks, visibleLimit]);

  return createPortal(
    <div className="completed-tasks-backdrop" onPointerDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <section ref={dialogRef} tabIndex={-1} className="completed-tasks-modal" role="dialog" aria-modal="true" aria-labelledby="completed-tasks-title">
        <header>
          <span><CheckCircle2 size={21} /></span>
          <div><p>HISTÓRICO DE PRODUÇÃO</p><h2 id="completed-tasks-title">Trabalhos finalizados</h2><small>{tasks.length} {tasks.length === 1 ? 'trabalho concluído' : 'trabalhos concluídos'} · {archivedCount} {archivedCount === 1 ? 'arquivado' : 'arquivados'}</small></div>
          <button type="button" onClick={onClose} aria-label="Fechar finalizados"><X size={19} /></button>
        </header>
        <nav className="completed-archive-filter" aria-label="Filtrar histórico de finalizados">
          <button type="button" className={archiveFilter === 'all' ? 'active' : ''} aria-pressed={archiveFilter === 'all'} onClick={() => setArchiveFilter('all')}>Todos <span>{tasks.length}</span></button>
          <button type="button" className={archiveFilter === 'board' ? 'active' : ''} aria-pressed={archiveFilter === 'board'} onClick={() => setArchiveFilter('board')}>No quadro <span>{boardCount}</span></button>
          <button type="button" className={archiveFilter === 'archived' ? 'active' : ''} aria-pressed={archiveFilter === 'archived'} onClick={() => setArchiveFilter('archived')}>Arquivados <span>{archivedCount}</span></button>
        </nav>
        <div className="completed-tasks-filters">
          <label className="completed-search"><Search size={15} /><input autoFocus value={searchTerm} onChange={(event) => setSearchTerm(event.target.value)} placeholder="Buscar por título ou cliente..." /></label>
          <label><span>Cliente</span><select value={clientId} onChange={(event) => setClientId(event.target.value)}><option value="">Todos os clientes</option>{availableClients.map((client) => <option key={client.id} value={client.id}>{client.name}</option>)}</select></label>
          <label><span>Mês</span><select value={month} onChange={(event) => setMonth(event.target.value)}><option value="">Todos os meses</option>{availableMonths.map((option) => <option key={option} value={option}>{formatCompletedMonth(option)}</option>)}</select></label>
        </div>
        <div className="completed-tasks-results">
          {loading ? <p role="status">Carregando histórico…</p> : null}
          {error ? <div className="editor-error" role="alert">{error}<button type="button" onClick={onRetry}>Tentar novamente</button></div> : null}
          {groupedTasks.map(([monthKey, monthTasks]) => (
            <section className="completed-month-group" key={monthKey}>
              <header><h3>{formatCompletedMonth(monthKey)}</h3><span>{monthTasks.length}</span></header>
              <div>
                {monthTasks.map((task) => {
                  const client = task.client_id ? clientById.get(task.client_id) : null;
                  return (
                    <div className={`completed-task-row ${task.archived_at ? 'archived' : ''}`} key={task.id}>
                      <button className="completed-task-open" type="button" onClick={() => onOpenTask(task)}>
                        <span className="completed-result-check">{task.archived_at ? <Archive size={16} /> : <CheckCircle2 size={16} />}</span>
                        <span><strong>{task.title}</strong><small>{client?.name ?? 'Sem cliente'}{task.archived_at ? ' · Arquivado' : ''}</small></span>
                        <time>{formatCompletedDate(completedTaskDate(task))}</time>
                      </button>
                      {task.archived_at && canRestore ? (
                        <button className="completed-task-restore" type="button" disabled={Boolean(restoringTaskId)} onClick={() => onRestore(task)} title="Restaurar no quadro">
                          {restoringTaskId === task.id ? <LoaderCircle className="spin" size={15} /> : <ArchiveRestore size={15} />}
                          <span>Restaurar</span>
                        </button>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </section>
          ))}
          {!loading && !error && !filteredCompletedTasks.length ? <div className="completed-tasks-empty"><Search size={22} /><strong>Nenhum finalizado encontrado</strong><small>Altere os filtros para visualizar outros trabalhos.</small></div> : null}
          {filteredCompletedTasks.length > visibleLimit ? <button type="button" className="column-add" onClick={() => setVisibleLimit((current) => current + 60)}>Mostrar mais finalizados ({filteredCompletedTasks.length - visibleLimit})</button> : null}
        </div>
      </section>
    </div>,
    document.body,
  );
}

function MemberProfilePanel({
  member,
  currentUserId,
  workspace,
  tasks,
  columns,
  clients,
  canManage,
  onClose,
  onMessage,
  onOpenTask,
  onChanged,
  onRemoved,
}: {
  member: WorkspaceMember;
  currentUserId: string;
  workspace: WorkspaceSummary;
  tasks: Task[];
  columns: BoardColumn[];
  clients: Client[];
  canManage: boolean;
  onClose: () => void;
  onMessage: (memberId: string) => void;
  onOpenTask: (task: Task) => void;
  onChanged: () => Promise<void>;
  onRemoved: () => Promise<void>;
}) {
  const [saving, setSaving] = useState<'role' | 'remove' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const appDialog = useAppDialog();
  const dialogRef = useDialogFocus<HTMLElement>(!appDialog.open, onClose, saving === null);
  const isCurrentUser = member.user_id === currentUserId;
  const assignedTasks = useMemo(() => tasks
    .filter((task) => task.assignee_id === member.user_id)
    .sort((first, second) => taskSortValue(first) - taskSortValue(second)), [member.user_id, tasks]);
  const activeTasks = assignedTasks.filter((task) => !task.completed_at);
  const overdueTasks = activeTasks.filter((task) => !task.first_sent_at && task.due_at && isOverdue(task.due_at));
  const nextDeadline = activeTasks.find((task) => !task.first_sent_at && task.due_at && !isOverdue(task.due_at));
  const visibleTasks = activeTasks.slice(0, 6);

  const updateRole = async (role: Exclude<WorkspaceMember['role'], 'owner'>) => {
    if (!supabase || !canManage || member.role === 'owner' || isCurrentUser) return;
    setSaving('role');
    setError(null);
    const { error: roleError } = await supabase.rpc('change_workspace_member_role', {
      target_workspace: workspace.id,
      target_user: member.user_id,
      member_role: role,
    });
    setSaving(null);
    if (roleError) return setError(roleError.message);
    await onChanged();
  };

  const removeMember = async () => {
    if (!supabase || !canManage || member.role === 'owner' || isCurrentUser) return;
    const confirmed = await appDialog.confirm({
      title: `Remover ${member.display_name}?`,
      description: 'O membro perderá o acesso e as tarefas atribuídas ficarão sem responsável.',
      confirmLabel: 'Remover membro',
      tone: 'danger',
    });
    if (!confirmed) return;
    setSaving('remove');
    setError(null);
    const { error: removeError } = await supabase.rpc('remove_workspace_member', {
      target_workspace: workspace.id,
      target_user: member.user_id,
    });
    setSaving(null);
    if (removeError) return setError(removeError.message);
    await onRemoved();
  };

  return (
    <div className="member-profile-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget && saving === null) onClose(); }}>
      <aside ref={dialogRef} tabIndex={-1} className="member-profile-panel" role="dialog" aria-modal="true" aria-label={`Perfil de ${member.display_name}`}>
        <div className="member-profile-glow" aria-hidden="true" />
        <header className="member-profile-header">
          <div><p>PERFIL DO COLABORADOR</p><span>Informações e carga de trabalho</span></div>
          <button type="button" disabled={saving !== null} onClick={onClose} aria-label="Fechar perfil"><X size={19} /></button>
        </header>

        <section className="member-profile-identity">
          <div className="member-profile-avatar">
            {member.avatar_url ? <img src={member.avatar_url} alt="" /> : <span>{memberInitials(member.display_name)}</span>}
            <i className={member.availability} title={availabilityLabel(member.availability)} />
          </div>
          <div className="member-profile-name">
            <span className={`member-availability-pill ${member.availability}`}>{availabilityLabel(member.availability)}</span>
            <h2>{member.display_name}</h2>
            <p><ShieldCheck size={14} />{member.specialty || roleLabel(member.role)}</p>
            {member.email ? <p><Mail size={14} />{member.email}</p> : null}
          </div>
        </section>

        {member.bio ? <p className="member-profile-bio">{member.bio}</p> : null}

        <div className="member-presence-explanation"><Wifi size={15} /><span><strong>{availabilityLabel(member.availability)}</strong><small>{availabilityDescription(member.availability, activeTasks.length)}</small></span></div>

        {!isCurrentUser ? <button type="button" className="member-profile-message-button" onClick={() => onMessage(member.user_id)}><MessageSquare size={15} />Enviar mensagem</button> : null}

        <section className="member-profile-stats" aria-label="Resumo de tarefas">
          <article><span><CheckCircle2 size={16} /></span><strong>{activeTasks.length}</strong><small>Em andamento</small></article>
          <article className={overdueTasks.length ? 'warning' : ''}><span><AlertTriangle size={16} /></span><strong>{overdueTasks.length}</strong><small>Atrasadas</small></article>
          <article><span><CalendarClock size={16} /></span><strong>{nextDeadline?.due_at ? formatDate(nextDeadline.due_at) : '—'}</strong><small>Próximo prazo</small></article>
        </section>

        <section className="member-profile-tasks">
          <div className="member-profile-section-heading"><div><p>TRABALHOS ATUAIS</p><h3>Tarefas atribuídas</h3></div><span>{activeTasks.length}</span></div>
          <div className="member-profile-task-list">
            {visibleTasks.map((task) => {
              const column = columns.find((item) => item.id === task.column_id);
              const client = clients.find((item) => item.id === task.client_id);
              const countdown = taskCountdown(task);
              return (
                <button type="button" key={task.id} onClick={() => onOpenTask(task)}>
                  <i style={{ background: column?.color ?? '#8b8fa3' }} />
                  <span><strong>{task.title}</strong><small>{client?.name || column?.name || 'Produção'}</small></span>
                  <em className={countdown.state}>{countdown.label}</em>
                </button>
              );
            })}
            {!visibleTasks.length ? <div className="member-profile-empty"><CheckCircle2 size={21} /><span>Nenhuma tarefa ativa no momento.</span></div> : null}
          </div>
          {activeTasks.length > visibleTasks.length ? <p className="member-profile-more">Mais {activeTasks.length - visibleTasks.length} tarefas no quadro</p> : null}
        </section>

        {canManage && member.role !== 'owner' && !isCurrentUser ? (
          <section className="member-profile-admin">
            <div className="member-profile-section-heading"><div><p>ADMINISTRAÇÃO</p><h3>Acesso à equipe</h3></div><Settings size={17} /></div>
            <label><span>Cargo</span><select value={member.role} disabled={saving !== null} onChange={(event) => void updateRole(event.target.value as 'admin' | 'editor')}><option value="editor">Editor</option><option value="admin">Administrador</option></select></label>
            <button type="button" className="danger-button" disabled={saving !== null} onClick={() => void removeMember()}>{saving === 'remove' ? <LoaderCircle className="spinner" size={15} /> : <Trash2 size={15} />}Remover da equipe</button>
          </section>
        ) : null}

        {error ? <div className="panel-error member-profile-error">{error}</div> : null}
      </aside>
      {appDialog.host}
    </div>
  );
}

function TaskEditor({
  mode,
  task,
  latestTask,
  board,
  firstColumn,
  workspace,
  clients,
  members,
  columns,
  links: suppliedLinks,
  userId,
  canManagePlanning,
  onClose,
  onChanged,
  onLinksChanged,
}: {
  mode: 'new' | 'edit';
  task: Task | null;
  latestTask: Task | null;
  board: Board;
  firstColumn: BoardColumn;
  workspace: WorkspaceSummary;
  clients: Client[];
  members: WorkspaceMember[];
  columns: BoardColumn[];
  links: TaskLink[];
  userId: string;
  canManagePlanning: boolean;
  onClose: () => void;
  onChanged: () => Promise<void>;
  onLinksChanged: () => Promise<void>;
}) {
  const initialDraft = useMemo<TaskDraft>(() => task ? taskToDraft(task) : emptyDraft, [task]);
  const [draft, setDraft] = useState<TaskDraft>(initialDraft);
  const draftRef = useRef(draft);
  useEffect(() => { draftRef.current = draft; }, [draft]);
  const [archivedLinks, setArchivedLinks] = useState<TaskLink[]>([]);
  const links = task?.archived_at ? archivedLinks : suppliedLinks;
  const [copyDuplicateLinks, setCopyDuplicateLinks] = useState(false);
  const [duplicating, setDuplicating] = useState(false);
  const templateInitialRef = useRef('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [linkLabel, setLinkLabel] = useState('Arquivos para download');
  const [linkUrl, setLinkUrl] = useState('');
  const [linkCategory, setLinkCategory] = useState<TaskLinkCategory>('download');
  const [clientTemplate, setClientTemplate] = useState<ClientTaskTemplate | null>(null);
  const [templateDraft, setTemplateDraft] = useState<ClientTaskTemplateDraft | null>(null);
  const [templateLoading, setTemplateLoading] = useState(false);
  const [templateSaving, setTemplateSaving] = useState(false);
  const [showTemplatePanel, setShowTemplatePanel] = useState(false);
  const [templateNotice, setTemplateNotice] = useState<string | null>(null);
  const [templateUndo, setTemplateUndo] = useState<{ draft: TaskDraft; linkLabel: string } | null>(null);
  const [unbilledShortClientId, setUnbilledShortClientId] = useState<string | null>(null);
  const [showCustomDueDate, setShowCustomDueDate] = useState(mode === 'edit' && Boolean(initialDraft.due_at));
  const templateRequestRef = useRef(0);
  const [activities, setActivities] = useState<TaskActivity[]>([]);
  const [activityLimit, setActivityLimit] = useState(40);
  const [hasMoreActivities, setHasMoreActivities] = useState(false);
  const [showActivity, setShowActivity] = useState(false);
  const [comments, setComments] = useState<TaskComment[]>([]);
  const [commentBody, setCommentBody] = useState('');
  const [commentKind, setCommentKind] = useState<TaskCommentKind>('change_request');
  const [commentSaving, setCommentSaving] = useState(false);
  const [linkSaving, setLinkSaving] = useState(false);
  const [resolvingCommentId, setResolvingCommentId] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [activityError, setActivityError] = useState<string | null>(null);
  const appDialog = useAppDialog();
  const dirty = useMemo(() => JSON.stringify(draft) !== JSON.stringify(initialDraft)
    || Boolean(linkUrl.trim()) || Boolean(commentBody.trim())
    || (showTemplatePanel && JSON.stringify(templateDraft) !== templateInitialRef.current), [draft, initialDraft, linkUrl, commentBody, showTemplatePanel, templateDraft]);
  const busy = saving || linkSaving || commentSaving || templateSaving || resolvingCommentId !== null || deleting || duplicating;
  const hasConflict = mode === 'edit' && (!latestTask || latestTask.updated_at !== task?.updated_at);

  const requestClose = async () => {
    if (busy) return;
    if (dirty) {
      const discard = await appDialog.confirm({
        title: 'Descartar alterações?',
        description: 'As informações que ainda não foram salvas serão perdidas.',
        confirmLabel: 'Descartar',
        tone: 'danger',
      });
      if (!discard) return;
    }
    onClose();
  };
  const closeTemplatePanel = async () => {
    if (templateSaving) return;
    if (JSON.stringify(templateDraft) !== templateInitialRef.current && !await appDialog.confirm({
      title: 'Descartar alterações do modelo?', description: 'O modelo ainda não foi salvo.', confirmLabel: 'Descartar', tone: 'danger',
    })) return;
    setShowTemplatePanel(false);
  };
  const dialogRef = useDialogFocus<HTMLElement>(!appDialog.open, () => void requestClose(), !busy);

  const loadReviewData = useCallback(async () => {
    if (!supabase || !task) return;
    const [activityResult, commentResult, archivedLinkResult] = await Promise.all([
      supabase.from('task_activities').select('*').eq('task_id', task.id).order('created_at', { ascending: false }).limit(activityLimit + 1),
      supabase.from('task_comments').select('*').eq('task_id', task.id).order('created_at', { ascending: true }),
      task.archived_at ? supabase.from('task_links').select('*').eq('task_id', task.id).order('created_at') : Promise.resolve({ data: [], error: null }),
    ]);
    const loadError = activityResult.error ?? commentResult.error ?? archivedLinkResult.error;
    if (loadError) {
      setActivityError(loadError.message);
      return;
    }
    setActivityError(null);
    const nextActivities = (activityResult.data ?? []) as TaskActivity[];
    setHasMoreActivities(nextActivities.length > activityLimit);
    setActivities(nextActivities.slice(0, activityLimit));
    setComments((commentResult.data ?? []) as TaskComment[]);
    if (task.archived_at) setArchivedLinks((archivedLinkResult.data ?? []) as TaskLink[]);
  }, [activityLimit, task]);

  useEffect(() => { void loadReviewData(); }, [loadReviewData]);
  useEffect(() => { setShowActivity(false); }, [task?.id]);

  useEffect(() => {
    if (!supabase || !task) return;
    const realtimeClient = supabase;
    const channel = realtimeClient
      .channel(`editflow-review:${task.id}:${userId}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'task_comments', filter: `task_id=eq.${task.id}` }, () => void loadReviewData())
      .on('postgres_changes', { event: '*', schema: 'public', table: 'task_activities', filter: `task_id=eq.${task.id}` }, () => void loadReviewData())
      .subscribe();
    return () => { void realtimeClient.removeChannel(channel); };
  }, [loadReviewData, task, userId]);

  const fetchClientTemplate = async (clientId: string) => {
    if (!supabase) return null;
    const { data, error: templateError } = await supabase
      .from('client_task_templates')
      .select('*')
      .eq('client_id', clientId)
      .maybeSingle();
    if (templateError) throw templateError;
    return data as ClientTaskTemplate | null;
  };

  const applyClientTemplate = (template: ClientTaskTemplate, baseDraft: TaskDraft, allowUndo = true) => {
    if (allowUndo) setTemplateUndo({ draft: baseDraft, linkLabel });
    setClientTemplate(template);
    setDraft({
      ...baseDraft,
      title: template.title_template || baseDraft.title,
      description: template.description_template,
      priority: template.priority,
      assignee_id: template.assignee_id ?? '',
      due_at: calculateDueDate(template.due_offset_days, template.due_business_days),
    });
    setLinkLabel(template.link_label);
    setShowCustomDueDate(false);
    const clientName = clients.find((client) => client.id === template.client_id)?.name ?? 'cliente';
    setTemplateNotice(`Modelo de ${clientName} aplicado.`);
  };

  const changeTaskClient = async (clientId: string) => {
    const nextDraft = { ...draft, client_id: clientId };
    const requestId = ++templateRequestRef.current;
    setDraft(nextDraft);
    setClientTemplate(null);
    setTemplateUndo(null);
    setTemplateNotice(null);
    setShowTemplatePanel(false);
    if (!clientId || !canManagePlanning) return;

    setTemplateLoading(true);
    try {
      const template = await fetchClientTemplate(clientId);
      if (requestId !== templateRequestRef.current) return;
      setClientTemplate(template);
      if (template && mode === 'new') {
        if (JSON.stringify(draftRef.current) === JSON.stringify(nextDraft)) applyClientTemplate(template, nextDraft);
        else setTemplateNotice('Modelo disponível. Como você continuou digitando, seus dados foram mantidos. Use Modelo para revisar e aplicar.');
      }
      else if (!template) setTemplateNotice('Este cliente ainda não possui um modelo padrão.');
    } catch (templateError) {
      if (requestId !== templateRequestRef.current) return;
      setError(readErrorMessage(templateError, 'Não foi possível carregar o modelo do cliente.'));
    } finally {
      if (requestId === templateRequestRef.current) setTemplateLoading(false);
    }
  };

  const openTemplateEditor = async () => {
    if (!draft.client_id || templateLoading) return;
    setTemplateLoading(true);
    setError(null);
    try {
      const template = clientTemplate?.client_id === draft.client_id
        ? clientTemplate
        : await fetchClientTemplate(draft.client_id);
      setClientTemplate(template);
      const nextTemplateDraft = template ? {
        title_template: template.title_template,
        description_template: template.description_template,
        priority: template.priority,
        assignee_id: template.assignee_id,
        due_offset_days: template.due_offset_days,
        due_business_days: template.due_business_days,
        link_label: template.link_label,
      } : {
        title_template: draft.title,
        description_template: draft.description,
        priority: draft.priority,
        assignee_id: draft.assignee_id || null,
        due_offset_days: calendarDayOffset(draft.due_at),
        due_business_days: false,
        link_label: linkLabel.trim() || 'Arquivos para download',
      };
      setTemplateDraft(nextTemplateDraft);
      templateInitialRef.current = JSON.stringify(nextTemplateDraft);
      setShowTemplatePanel(true);
    } catch (templateError) {
      setError(readErrorMessage(templateError, 'Não foi possível abrir o modelo do cliente.'));
    } finally {
      setTemplateLoading(false);
    }
  };

  const saveClientTemplate = async () => {
    if (!supabase || !draft.client_id || !templateDraft || templateSaving) return;
    setTemplateSaving(true);
    setError(null);
    const payload = {
      client_id: draft.client_id,
      workspace_id: workspace.id,
      title_template: templateDraft.title_template.trim(),
      description_template: templateDraft.description_template.trim(),
      priority: templateDraft.priority,
      assignee_id: templateDraft.assignee_id || null,
      due_offset_days: Math.max(0, Math.min(365, Math.trunc(templateDraft.due_offset_days))),
      due_business_days: templateDraft.due_business_days,
      link_label: templateDraft.link_label.trim() || 'Arquivos para download',
      created_by: userId,
    };
    const { data, error: templateError } = await supabase
      .from('client_task_templates')
      .upsert(payload, { onConflict: 'client_id' })
      .select('*')
      .single();
    setTemplateSaving(false);
    if (templateError) {
      setError(templateError.message);
      return;
    }
    const savedTemplate = data as ClientTaskTemplate;
    setShowTemplatePanel(false);
    applyClientTemplate(savedTemplate, draft, false);
    setTemplateNotice('Modelo salvo e aplicado à tarefa atual.');
  };

  const removeClientTemplate = async () => {
    if (!supabase || !clientTemplate || templateSaving) return;
    const confirmed = await appDialog.confirm({
      title: 'Remover modelo deste cliente?',
      description: 'As tarefas existentes não serão alteradas. As próximas deixarão de ser preenchidas automaticamente.',
      confirmLabel: 'Remover modelo',
      tone: 'danger',
    });
    if (!confirmed) return;
    setTemplateSaving(true);
    const { error: templateError } = await supabase.from('client_task_templates').delete().eq('client_id', clientTemplate.client_id);
    setTemplateSaving(false);
    if (templateError) return setError(templateError.message);
    setClientTemplate(null);
    setTemplateDraft(null);
    setShowTemplatePanel(false);
    setTemplateNotice('Modelo removido. A tarefa atual foi mantida.');
  };

  const undoTemplateApplication = () => {
    if (!templateUndo) return;
    setDraft(templateUndo.draft);
    setLinkLabel(templateUndo.linkLabel);
    setTemplateUndo(null);
    setTemplateNotice('Aplicação do modelo desfeita.');
  };

  const setQuickDueDate = (days: number | null) => {
    setDraft((current) => ({ ...current, due_at: days === null ? '' : calculateDueDate(days) }));
    setShowCustomDueDate(false);
  };

  // Owners are warned when a short would not generate an earning for the chosen client.
  useEffect(() => {
    if (!supabase || workspace.role !== 'owner' || draft.content_type !== 'short' || !draft.client_id) {
      setUnbilledShortClientId(null);
      return;
    }
    let cancelled = false;
    const clientId = draft.client_id;
    void supabase
      .from('client_billing_settings')
      .select('pricing_model, bundle_short_count, short_amount')
      .eq('client_id', clientId)
      .maybeSingle()
      .then(({ data, error: billingError }) => {
        if (cancelled || billingError) return;
        const setting = data ? {
          pricing_model: data.pricing_model as 'per_video' | 'bundle',
          bundle_short_count: Number(data.bundle_short_count ?? 0),
          short_amount: data.short_amount === null || data.short_amount === undefined ? null : Number(data.short_amount),
        } : null;
        setUnbilledShortClientId(setting && !isShortBillable(setting) ? clientId : null);
      });
    return () => { cancelled = true; };
  }, [draft.client_id, draft.content_type, workspace.role]);

  const saveTask = async (event: FormEvent) => {
    event.preventDefault();
    if (!supabase || !draft.title.trim()) {
      setError('Digite um título para a tarefa.');
      return;
    }
    if (hasConflict) return setError('Esta tarefa mudou em outra sessão. Feche e abra os detalhes novamente antes de salvar. Seu rascunho foi mantido.');
    if (mode === 'edit' && !Object.keys(taskDraftChanges(initialDraft, draft, canManagePlanning)).length) {
      await requestClose();
      return;
    }
    if ((commentBody.trim() || (mode === 'edit' && linkUrl.trim()) || (showTemplatePanel && JSON.stringify(templateDraft) !== templateInitialRef.current))
      && !await appDialog.confirm({ title: 'Salvar apenas os dados da tarefa?', description: 'Existe um feedback, link ou modelo ainda não salvo. Salvar a tarefa fecha este painel e descarta esses rascunhos.', confirmLabel: 'Salvar e fechar' })) return;
    let normalizedUrl: string;
    try { normalizedUrl = mode === 'new' ? normalizeTaskUrl(linkUrl) : ''; }
    catch { return setError('Digite um link válido HTTP ou HTTPS, sem usuário ou senha.'); }
    setSaving(true);
    setError(null);

    const payload = {
      title: draft.title.trim(),
      description: draft.description.trim(),
      priority: draft.priority,
      due_at: draft.due_at ? new Date(`${draft.due_at}T12:00:00`).toISOString() : null,
      client_id: draft.client_id || null,
      assignee_id: draft.assignee_id || null,
      revision_round: Math.max(1, Math.min(99, draft.revision_round || 1)),
    };

    if (mode === 'new' && !canManagePlanning) {
      setSaving(false);
      setError('Somente proprietários e administradores podem criar tarefas.');
      return;
    }

    const result = mode === 'new'
      ? await supabase.rpc('create_task_with_download_link', {
          workspace_target: workspace.id,
          board_target: board.id,
          column_target: firstColumn.id,
          client_target: payload.client_id,
          assignee_target: payload.assignee_id,
          task_title: payload.title,
          task_description: payload.description,
          task_priority: payload.priority,
          task_position: Date.now(),
          task_due_at: payload.due_at,
          task_revision_round: payload.revision_round,
          download_label: normalizedUrl ? linkLabel.trim() || 'Arquivos para download' : null,
          download_url: normalizedUrl || null,
          task_content_type: draft.content_type,
        })
      : await supabase.from('tasks').update(taskDraftChanges(initialDraft, draft, canManagePlanning)).eq('id', task!.id).eq('updated_at', task!.updated_at).select('id').maybeSingle();

    if (result.error || (mode === 'edit' && !result.data)) {
      setError(result.error?.message ?? 'A tarefa mudou em outra sessão. Feche e abra novamente antes de salvar.');
      setSaving(false);
      return;
    }
    await onChanged();
  };

  const addLink = async () => {
    if (!supabase || !task || !linkLabel.trim() || !linkUrl.trim() || linkSaving) return;
    let normalizedUrl: string;
    try { normalizedUrl = normalizeTaskUrl(linkUrl); }
    catch { return setError('Digite um link válido HTTP ou HTTPS, sem usuário ou senha.'); }
    setLinkSaving(true);
    const { error: linkError } = await supabase.from('task_links').insert({
      task_id: task.id,
      label: linkLabel.trim(),
      url: normalizedUrl,
      category: linkCategory,
      created_by: userId,
    });
    if (linkError) { setError(linkError.message); setLinkSaving(false); return; }
    setLinkUrl('');
    await onLinksChanged();
    await loadReviewData();
    setLinkSaving(false);
  };

  const removeLink = async (linkId: string) => {
    if (!supabase) return;
    if (!await appDialog.confirm({ title: 'Remover este link?', description: 'O arquivo original não será excluído. Apenas o link será removido da tarefa.', confirmLabel: 'Remover link', tone: 'danger' })) return;
    const { error: removeError } = await supabase.from('task_links').delete().eq('id', linkId);
    if (removeError) setError(removeError.message);
    else {
      await onLinksChanged();
      await loadReviewData();
    }
  };

  const addComment = async () => {
    if (!supabase || !task || !commentBody.trim()) return;
    setCommentSaving(true);
    setError(null);
    const { error: commentError } = await supabase.from('task_comments').insert({
      task_id: task.id,
      workspace_id: workspace.id,
      author_id: userId,
      kind: commentKind,
      body: commentBody.trim(),
      revision_round: draft.revision_round,
    });
    setCommentSaving(false);
    if (commentError) { setError(commentError.message); return; }
    setCommentBody('');
    await loadReviewData();
  };

  const toggleCommentResolved = async (comment: TaskComment) => {
    if (!supabase || resolvingCommentId) return;
    setResolvingCommentId(comment.id);
    const nextResolved = !comment.is_resolved;
    const { error: commentError } = await supabase
      .from('task_comments')
      .update({
        is_resolved: nextResolved,
        resolved_by: nextResolved ? userId : null,
        resolved_at: nextResolved ? new Date().toISOString() : null,
      })
      .eq('id', comment.id);
    if (commentError) { setError(commentError.message); setResolvingCommentId(null); return; }
    await loadReviewData();
    setResolvingCommentId(null);
  };

  const deleteTask = async () => {
    if (!supabase || !task || deleting) return;
    const confirmed = await appDialog.confirm({
      title: `Excluir “${task.title}”?`,
      description: task.completed_at
        ? 'A tarefa, seus links, comentários e histórico serão removidos permanentemente. O ganho relacionado a ela também será excluído, mesmo que já tenha sido recebido, e os ganhos serão recalculados.'
        : 'A tarefa, seus links, comentários e histórico serão removidos permanentemente. Se houver um ganho relacionado a ela, ele também será excluído e os ganhos serão recalculados.',
      confirmLabel: 'Excluir tarefa',
      tone: 'danger',
    });
    if (!confirmed) return;
    setDeleting(true);
    const { error: deleteError } = await supabase.from('tasks').delete().eq('id', task.id);
    if (deleteError) { setError(deleteError.message); setDeleting(false); }
    else await onChanged();
  };

  const duplicateTask = async () => {
    if (!supabase || !task || busy) return;
    if (!await appDialog.confirm({ title: 'Duplicar esta tarefa?', description: 'A cópia usa os dados salvos e vai para a primeira etapa, sem prazo, conclusão, ganhos ou histórico. Alterações ainda não salvas não serão copiadas.', confirmLabel: 'Criar cópia' })) return;
    setDuplicating(true);
    try {
      const { error: duplicateError } = await supabase.rpc('duplicate_task', { target_task: task.id, copy_links: copyDuplicateLinks });
      if (duplicateError) throw duplicateError;
      await onChanged();
    } catch (duplicateError) { setError(readErrorMessage(duplicateError, 'Não foi possível duplicar.')); }
    finally { setDuplicating(false); }
  };

  return (
    <div className="editor-backdrop" onPointerDown={(event) => { if (event.target === event.currentTarget) void requestClose(); }}>
      <aside ref={dialogRef} tabIndex={-1} className="task-editor" aria-modal="true" role="dialog" aria-label={mode === 'new' ? 'Nova tarefa' : 'Editar tarefa'}>
        <header className="editor-header">
          <div><p>{mode === 'new' ? 'NOVO TRABALHO' : 'DETALHES DO TRABALHO'}</p><h2>{mode === 'new' ? 'Criar tarefa' : task?.title}</h2></div>
          <button type="button" disabled={busy} onClick={() => void requestClose()} aria-label="Fechar"><X size={20} /></button>
        </header>

        <form className="editor-form" onSubmit={saveTask}>
          {hasConflict ? <div className="editor-error" role="alert">Esta tarefa foi alterada ou removida em outra sessão. Seu rascunho foi preservado. Feche e abra novamente para consultar a versão atual.</div> : null}
          {task?.archived_at ? <div className="editor-permission-note">Tarefa arquivada. Restaure pelo histórico para retomar o trabalho.</div> : null}
          {!canManagePlanning ? <div className="editor-permission-note">Como editor, você pode mover esta tarefa, atualizar a versão, adicionar links e responder aos ajustes. O planejamento é controlado pelos administradores.</div> : null}
          {mode === 'edit' && task?.first_sent_at ? (
            <div className="task-started-note"><span><CheckCircle2 size={17} /></span><div><small>PRIMEIRO ENVIO AO CLIENTE</small><strong>{deliveryLabel(task)} · {formatActivityDate(task.first_sent_at)}</strong><em>{task.first_sent_due_at ? `Prazo original: ${formatDate(task.first_sent_due_at)}. ` : ''}Preservado durante alterações e reenvios.</em></div></div>
          ) : null}
          {mode === 'edit' && task?.started_at ? (
            <div className="task-started-note">
              <span><CalendarClock size={16} /></span>
              <div><small>TRABALHO INICIADO</small><strong>{formatActivityDate(task.started_at)}</strong><em>por {members.find((member) => member.user_id === task.started_by)?.display_name ?? 'um membro'}</em></div>
            </div>
          ) : null}
          <div className="task-format-field">
            <span className="editor-field-label">Formato</span>
            <div className="task-format-switch" role="group" aria-label="Formato da entrega">
              {(['video', 'short'] as TaskContentType[]).map((type) => <button type="button" key={type} className={draft.content_type === type ? 'active' : ''} aria-pressed={draft.content_type === type} disabled={!canManagePlanning} onClick={() => setDraft({ ...draft, content_type: type })}>{type === 'short' ? <Smartphone size={14} /> : <Video size={14} />}{contentTypeLabel(type)}</button>)}
            </div>
          </div>
          <label><span>Título</span><input maxLength={180} value={draft.title} disabled={!canManagePlanning} onChange={(event) => setDraft({ ...draft, title: event.target.value })} placeholder="Ex.: Vídeo da campanha de inverno" autoFocus /></label>
          <label><span>Descrição</span><textarea value={draft.description} disabled={!canManagePlanning} onChange={(event) => setDraft({ ...draft, description: event.target.value })} placeholder="Briefing rápido, formato e observações..." rows={4} /></label>

          <div className="editor-grid">
            <label><span>Prioridade</span><select value={draft.priority} disabled={!canManagePlanning} onChange={(event) => setDraft({ ...draft, priority: event.target.value as TaskPriority })}><option value="low">Baixa</option><option value="normal">Normal</option><option value="high">Alta</option><option value="urgent">Urgente</option></select></label>
            <div className="due-date-field">
              <span className="editor-field-label">Prazo</span>
              <div className="due-date-control">
                <div className="due-date-summary"><CalendarClock size={15} /><strong>{draft.due_at ? formatTaskDueDate(draft.due_at) : 'Sem prazo'}</strong><button type="button" disabled={!canManagePlanning} onClick={() => setShowCustomDueDate((show) => !show)}>Personalizar</button></div>
                <div className="due-date-shortcuts">
                  {[{ label: 'Hoje', days: 0 }, { label: 'Amanhã', days: 1 }, { label: '+3 dias', days: 3 }, { label: '+7 dias', days: 7 }].map((option) => <button type="button" key={option.label} className={draft.due_at === calculateDueDate(option.days) ? 'active' : ''} disabled={!canManagePlanning} onClick={() => setQuickDueDate(option.days)}>{option.label}</button>)}
                  <button type="button" className={!draft.due_at ? 'active' : ''} disabled={!canManagePlanning} onClick={() => setQuickDueDate(null)}>Sem prazo</button>
                </div>
                {showCustomDueDate ? <input type="date" value={draft.due_at} disabled={!canManagePlanning} onChange={(event) => setDraft({ ...draft, due_at: event.target.value })} /> : null}
              </div>
            </div>
          </div>

          <label>
            <span>Cliente</span>
            <div className="client-template-row">
              <select value={draft.client_id} disabled={!canManagePlanning || templateLoading} onChange={(event) => void changeTaskClient(event.target.value)}><option value="">Sem cliente</option>{clients.map((client) => <option value={client.id} key={client.id}>{client.name}</option>)}</select>
              {canManagePlanning ? <button type="button" disabled={!draft.client_id || templateLoading} onClick={() => void openTemplateEditor()}>{templateLoading ? <LoaderCircle className="spinner" size={15} /> : <Sparkles size={15} />}Modelo</button> : null}
            </div>
          </label>

          {unbilledShortClientId && unbilledShortClientId === draft.client_id && draft.content_type === 'short' ? <div className="task-format-warning" role="status"><AlertTriangle size={14} /><span>Este cliente não tem valor de short configurado, então este short não vai gerar ganho. Configure em Gestão › Clientes.</span></div> : null}
          {templateNotice && draft.client_id ? <div className="task-template-notice"><Sparkles size={14} /><span>{templateNotice}</span>{templateUndo ? <button type="button" onClick={undoTemplateApplication}>Desfazer</button> : null}</div> : null}

          {showTemplatePanel && templateDraft && draft.client_id ? (
            <section className="task-template-panel">
              <header><div><p>MODELO DO CLIENTE</p><h3>{clientTemplate ? 'Editar modelo padrão' : 'Criar modelo padrão'}</h3></div><button type="button" disabled={templateSaving} onClick={() => void closeTemplatePanel()} aria-label="Fechar modelo"><X size={16} /></button></header>
              <label><span>Título padrão <small>Opcional</small></span><input maxLength={180} value={templateDraft.title_template} onChange={(event) => setTemplateDraft({ ...templateDraft, title_template: event.target.value })} placeholder="Deixe vazio para não preencher o título" /></label>
              <label><span>Descrição padrão</span><textarea maxLength={4000} rows={3} value={templateDraft.description_template} onChange={(event) => setTemplateDraft({ ...templateDraft, description_template: event.target.value })} placeholder="Briefing que se repete neste cliente" /></label>
              <div className="task-template-grid">
                <label><span>Prioridade</span><select value={templateDraft.priority} onChange={(event) => setTemplateDraft({ ...templateDraft, priority: event.target.value as TaskPriority })}><option value="low">Baixa</option><option value="normal">Normal</option><option value="high">Alta</option><option value="urgent">Urgente</option></select></label>
                <label><span>Responsável</span><select value={templateDraft.assignee_id ?? ''} onChange={(event) => setTemplateDraft({ ...templateDraft, assignee_id: event.target.value || null })}><option value="">Sem responsável</option>{members.map((member) => <option value={member.user_id} key={member.user_id}>{member.display_name}</option>)}</select></label>
                <label><span>Prazo após criar</span><div className="template-days-input"><input type="number" min="0" max="365" value={templateDraft.due_offset_days} onChange={(event) => setTemplateDraft({ ...templateDraft, due_offset_days: Math.max(0, Math.min(365, Number(event.target.value) || 0)) })} /><small>dias</small></div></label>
                <label><span>Nome do link</span><input maxLength={100} value={templateDraft.link_label} onChange={(event) => setTemplateDraft({ ...templateDraft, link_label: event.target.value })} /></label>
              </div>
              <label className="template-business-days"><input type="checkbox" checked={templateDraft.due_business_days} onChange={(event) => setTemplateDraft({ ...templateDraft, due_business_days: event.target.checked })} /><span>Contar somente dias úteis</span></label>
              <footer>{clientTemplate ? <button type="button" className="template-remove" disabled={templateSaving} onClick={() => void removeClientTemplate()}>Remover modelo</button> : <span />}<button type="button" className="template-save" disabled={templateSaving} onClick={() => void saveClientTemplate()}>{templateSaving ? <LoaderCircle className="spinner" size={15} /> : <Sparkles size={15} />}Salvar e aplicar</button></footer>
            </section>
          ) : null}

          <div className="editor-grid">
            <label>
              <span>Editor responsável</span>
              <select value={draft.assignee_id} disabled={!canManagePlanning} onChange={(event) => setDraft({ ...draft, assignee_id: event.target.value })}>
                <option value="">Sem responsável</option>
                {members.map((member) => <option value={member.user_id} key={member.user_id}>{member.display_name} · {roleLabel(member.role)}</option>)}
              </select>
            </label>
            <label>
              <span>Versão atual</span>
              <div className="revision-input"><strong>V</strong><input type="number" min="1" max="99" value={draft.revision_round} onChange={(event) => setDraft({ ...draft, revision_round: Math.max(1, Math.min(99, Number(event.target.value) || 1)) })} /></div>
            </label>
          </div>

          {mode === 'new' && canManagePlanning ? (
            <div className="initial-link-panel">
              <div><Link2 size={17} /><span><strong>Arquivos para download</strong><small>Opcional — você também poderá adicionar depois.</small></span></div>
              <input value={linkLabel} onChange={(event) => setLinkLabel(event.target.value)} placeholder="Nome do link" />
              <input value={linkUrl} onChange={(event) => setLinkUrl(event.target.value)} placeholder="https://drive.google.com/..." inputMode="url" />
            </div>
          ) : null}

          {error ? <div className="editor-error" role="alert">{error}</div> : null}

          {mode === 'edit' && !task?.archived_at ? <label><span>Impedimento <small>Opcional</small></span><input maxLength={300} value={draft.blocked_reason} onChange={(event) => setDraft({ ...draft, blocked_reason: event.target.value })} placeholder="Ex.: Aguardando material do cliente" /><small>Deixe vazio quando o trabalho puder continuar.</small></label> : null}
          <button className="editor-save" type="submit" disabled={busy || templateLoading || hasConflict || Boolean(task?.archived_at)}>{saving ? <LoaderCircle className="spinner" size={18} /> : mode === 'new' ? 'Criar tarefa' : canManagePlanning ? 'Salvar alterações' : 'Salvar versão e impedimento'}</button>
        </form>

        {mode === 'edit' && task ? (
          <section className="links-section">
            <div className="section-title"><div><p>LINKS EXTERNOS</p><h3>Arquivos e entregas</h3></div><Link2 size={19} /></div>
            <div className="saved-links">
              {links.map((link) => (
                <div className="saved-link" key={link.id}>
                  <button className="link-open" onClick={() => void window.editflow.openExternal(link.url)}><span className={`link-kind ${link.category}`}>{linkCategoryLabel(link.category)}</span><strong>{link.label}</strong><small>{shortHost(link.url)}</small></button>
                  <button className="link-external" onClick={() => void window.editflow.openExternal(link.url)} aria-label="Abrir link"><ExternalLink size={16} /></button>
                  {canManagePlanning || link.created_by === userId ? <button className="link-delete" onClick={() => void removeLink(link.id)} aria-label="Excluir link"><Trash2 size={16} /></button> : <span />}
                </div>
              ))}
              {!links.length ? <p className="no-links">Nenhum link adicionado.</p> : null}
            </div>
            <div className="link-form">
              <select value={linkCategory} onChange={(event) => setLinkCategory(event.target.value as TaskLinkCategory)}><option value="download">Download</option><option value="briefing">Briefing</option><option value="reference">Referência</option><option value="review">Revisão</option><option value="delivery">Entrega</option></select>
              <input value={linkLabel} onChange={(event) => setLinkLabel(event.target.value)} placeholder="Nome do link" />
              <input value={linkUrl} onChange={(event) => setLinkUrl(event.target.value)} placeholder="https://drive.google.com/..." />
              <button type="button" disabled={linkSaving || !linkLabel.trim() || !linkUrl.trim()} onClick={() => void addLink()}>{linkSaving ? <LoaderCircle className="spinner" size={16} /> : <Plus size={16} />}Adicionar link</button>
            </div>
          </section>
        ) : null}

        {mode === 'edit' && task ? (
          <section className="review-section">
            <div className="section-title"><div><p>REVISÃO E FEEDBACK</p><h3>Comentários da V{draft.revision_round}</h3></div><MessageSquare size={19} /></div>
            <div className="comment-form">
              <select value={commentKind} onChange={(event) => setCommentKind(event.target.value as TaskCommentKind)}>
                <option value="change_request">Solicitação de ajuste</option>
                <option value="comment">Comentário</option>
              </select>
              <textarea value={commentBody} onChange={(event) => setCommentBody(event.target.value)} rows={3} placeholder="Descreva o ajuste ou deixe um comentário..." />
              <button type="button" disabled={commentSaving || !commentBody.trim()} onClick={() => void addComment()}>{commentSaving ? <LoaderCircle className="spinner" size={16} /> : <MessageSquare size={15} />}Adicionar feedback na V{draft.revision_round}</button>
            </div>
            <div className="comment-list">
              {comments.map((comment) => {
                const author = members.find((member) => member.user_id === comment.author_id);
                return (
                  <article className={`comment-item ${comment.is_resolved ? 'resolved' : ''}`} key={comment.id}>
                    <header><span className={`comment-kind ${comment.kind}`}>{comment.kind === 'change_request' ? 'Ajuste' : 'Comentário'}</span><b>V{comment.revision_round}</b><small>{formatActivityDate(comment.created_at)}</small></header>
                    <p>{comment.body}</p>
                    <footer><span>{comment.kind === 'change_request' ? 'Solicitado por' : 'Enviado por'} <strong>{author?.display_name || 'Membro'}</strong></span><button type="button" disabled={resolvingCommentId !== null} onClick={() => void toggleCommentResolved(comment)}>{resolvingCommentId === comment.id ? 'Salvando...' : comment.is_resolved ? 'Reabrir' : 'Marcar como resolvido'}</button></footer>
                  </article>
                );
              })}
              {!comments.length ? <p className="no-links">Nenhum comentário ou ajuste solicitado.</p> : null}
            </div>
          </section>
        ) : null}

        {mode === 'edit' && task ? (
          <section className={`activity-section ${showActivity ? 'expanded' : ''}`}>
            <button type="button" className="activity-toggle" aria-expanded={showActivity} onClick={() => setShowActivity((current) => !current)}>
              <span className="activity-toggle-icon"><History size={18} /></span>
              <span><small>HISTÓRICO</small><strong>Atividade do trabalho</strong></span>
              <em>{activities.length}{hasMoreActivities ? '+' : ''} {activities.length === 1 && !hasMoreActivities ? 'evento' : 'eventos'}</em>
              <ChevronDown size={17} />
            </button>
            {showActivity ? (
              <div className="activity-collapsible">
                {activityError ? <div className="editor-error" role="alert">{activityError}</div> : null}
                <div className="activity-list">
                  {activities.map((activity) => {
                    const actor = members.find((member) => member.user_id === activity.actor_id);
                    return (
                      <article className="activity-item" key={activity.id}>
                        <span className="activity-avatar">{memberInitials(actor?.display_name ?? 'Sistema')}</span>
                        <div><strong>{actor?.display_name || 'Sistema'}</strong><p>{activityDescription(activity, columns, members)}</p><small>{formatActivityDate(activity.created_at)}</small></div>
                      </article>
                    );
                  })}
                  {!activities.length && !activityError ? <p className="no-links">Nenhuma atividade registrada ainda.</p> : null}
                </div>
                {hasMoreActivities ? <button type="button" className="activity-load-more" onClick={() => setActivityLimit((current) => current + 40)}>Carregar atividades anteriores</button> : null}
              </div>
            ) : null}
          </section>
        ) : null}

        {mode === 'edit' && canManagePlanning ? <section className="task-duplicate"><label><input type="checkbox" checked={copyDuplicateLinks} onChange={(event) => setCopyDuplicateLinks(event.target.checked)} />Copiar também os links</label><button type="button" disabled={busy} onClick={() => void duplicateTask()}>{duplicating ? <LoaderCircle className="spin" size={15} /> : <Plus size={15} />}Duplicar tarefa</button></section> : null}
        {mode === 'edit' && canManagePlanning ? <button type="button" className="delete-task" disabled={busy} onClick={() => void deleteTask()}>{deleting ? <LoaderCircle className="spinner" size={16} /> : <Trash2 size={16} />}Excluir tarefa</button> : null}
      </aside>
      {appDialog.host}
    </div>
  );
}

function taskToDraft(task: Task): TaskDraft {
  return {
    blocked_reason: task.blocked_reason ?? '',
    title: task.title,
    description: task.description,
    priority: task.priority,
    content_type: task.content_type ?? 'video',
    due_at: task.due_at ? task.due_at.slice(0, 10) : '',
    client_id: task.client_id ?? '',
    assignee_id: task.assignee_id ?? '',
    revision_round: task.revision_round ?? 1,
  };
}

function priorityLabel(priority: TaskPriority) {
  return ({ low: 'Baixa', normal: 'Normal', high: 'Alta', urgent: 'Urgente' })[priority];
}

function linkCategoryLabel(category: TaskLinkCategory) {
  return ({ download: 'Download', briefing: 'Briefing', reference: 'Referência', review: 'Revisão', delivery: 'Entrega' })[category];
}

function activityDescription(activity: TaskActivity, columns: BoardColumn[], members: WorkspaceMember[]) {
  if (activity.action === 'created') return 'criou esta tarefa.';
  if (activity.action === 'updated' && activity.details.block_changed) return activity.details.blocked_reason ? `sinalizou impedimento: ${activity.details.blocked_reason}` : 'removeu o impedimento da tarefa.';
  if (activity.action === 'updated' && activity.details.client_submission) {
    if (!activity.details.first_submission) return 'reenviou o vídeo para revisão do cliente.';
    const result = activity.details.first_sent_late === true ? 'com atraso' : activity.details.first_sent_late === false ? 'no prazo' : 'sem prazo definido';
    return `enviou o vídeo ao cliente pela primeira vez, ${result}.`;
  }
  if (activity.action === 'updated') return 'atualizou os detalhes da tarefa.';
  if (activity.action === 'moved') {
    const from = columns.find((column) => column.id === activity.details.from_column_id)?.name ?? 'outra coluna';
    const to = columns.find((column) => column.id === activity.details.to_column_id)?.name ?? 'outra coluna';
    return `moveu a tarefa de ${from} para ${to}.`;
  }
  if (activity.action === 'assigned') {
    const assigneeId = activity.details.to_user_id;
    if (!assigneeId) return 'removeu o responsável pela tarefa.';
    const assignee = members.find((member) => member.user_id === assigneeId)?.display_name ?? 'um membro';
    return `atribuiu a tarefa para ${assignee}.`;
  }
  if (activity.action === 'link_added') return `adicionou o link “${activity.details.label ?? 'sem nome'}”.`;
  if (activity.action === 'link_removed') return `removeu o link “${activity.details.label ?? 'sem nome'}”.`;
  if (activity.action === 'revision_changed') return `alterou a revisão para V${activity.details.to_revision ?? '?'}.`;
  if (activity.action === 'comment_added') return `comentou na revisão V${activity.details.revision_round ?? '?'}.`;
  if (activity.action === 'adjustment_requested') return `solicitou um ajuste na revisão V${activity.details.revision_round ?? '?'}.`;
  if (activity.action === 'comment_resolved') return `marcou um feedback da V${activity.details.revision_round ?? '?'} como resolvido.`;
  if (activity.action === 'work_started') return 'iniciou o trabalho nesta tarefa.';
  if (activity.action === 'archived') return 'arquivou esta tarefa no histórico de finalizados.';
  if (activity.action === 'restored') return 'restaurou esta tarefa no quadro.';
  return `reabriu um feedback da V${activity.details.revision_round ?? '?'}.`;
}

function hasColumnAutomations(column: BoardColumn) {
  return column.automation_register_start
    || column.automation_client_review
    || Boolean(column.automation_required_link_category)
    || column.automation_notify_admins
    || Boolean(column.automation_inactivity_days)
    || column.is_completion;
}

function roleLabel(role: WorkspaceMember['role']) {
  if (role === 'owner') return 'Proprietário';
  if (role === 'admin') return 'Administrador';
  return 'Editor';
}

function memberInitials(name: string) {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  return `${parts[0]?.[0] ?? 'M'}${parts.length > 1 ? parts.at(-1)?.[0] ?? '' : ''}`.toUpperCase();
}

function availabilityLabel(availability: MemberAvailability) {
  if (availability === 'busy') return 'Ocupado';
  if (availability === 'away') return 'Ausente';
  if (availability === 'offline') return 'Offline';
  return 'Disponível';
}

function availabilityDescription(availability: MemberAvailability, activeTasks: number) {
  if (availability === 'offline') return 'O EditFlow está fechado ou sem conexão.';
  if (availability === 'away') return 'Computador inativo ou bloqueado há pelo menos 5 minutos.';
  if (availability === 'busy') return `Online com ${activeTasks} ${activeTasks === 1 ? 'trabalho ativo' : 'trabalhos ativos'}.`;
  return 'Online e sem trabalhos ativos.';
}

function productionViewStorageKey(userId: string, boardId: string) {
  return `editflow:production-view:${userId}:${boardId}`;
}

function isProductionView(value: string | null): value is ProductionView {
  return value === 'kanban' || value === 'list' || value === 'calendar';
}

function localDayKey(date: Date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function normalizeText(value: string) {
  return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase('pt-BR');
}

function taskSortValue(task: Task) {
  return task.due_at ? new Date(task.due_at).getTime() : Number.MAX_SAFE_INTEGER;
}

function completedTaskDate(task: Task) {
  return task.completed_at ?? task.updated_at;
}

function completedTaskTime(task: Task) {
  return new Date(completedTaskDate(task)).getTime();
}

function completedTaskMonth(task: Task) {
  const date = new Date(completedTaskDate(task));
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
}

function formatCompletedMonth(month: string) {
  const [year, monthNumber] = month.split('-').map(Number);
  if (!year || !monthNumber) return month;
  const formatted = new Intl.DateTimeFormat('pt-BR', { month: 'long', year: 'numeric' }).format(new Date(year, monthNumber - 1, 1));
  return formatted.charAt(0).toLocaleUpperCase('pt-BR') + formatted.slice(1);
}

function formatCompletedDate(date: string) {
  return new Intl.DateTimeFormat('pt-BR', { day: '2-digit', month: 'short', year: 'numeric' }).format(new Date(date));
}

function formatDate(date: string) {
  return new Intl.DateTimeFormat('pt-BR', { day: '2-digit', month: 'short' }).format(new Date(date));
}

function formatCardDate(date: string) {
  const parsed = new Date(date);
  const day = String(parsed.getDate()).padStart(2, '0');
  const month = new Intl.DateTimeFormat('pt-BR', { month: 'short' }).format(parsed).replace('.', '').toUpperCase();
  return `${day} ${month} ${parsed.getFullYear()}`;
}

function formatTaskDueDate(date: string) {
  const [year, month, day] = date.slice(0, 10).split('-').map(Number);
  return new Intl.DateTimeFormat('pt-BR', {
    weekday: 'short',
    day: '2-digit',
    month: 'short',
  }).format(new Date(year, month - 1, day));
}

function taskCountdown(task: Task, completed = false, awaitingClient = false): { label: string; state: 'neutral' | 'soon' | 'overdue' | 'completed' } {
  if (completed) return { label: 'Finalizado', state: 'completed' };
  const sentLabel = deliveryLabel(task);
  if (sentLabel) return { label: awaitingClient ? 'Aguardando cliente' : sentLabel, state: 'neutral' };
  const date = task.due_at;
  if (!date) return { label: 'Sem prazo', state: 'neutral' };
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const due = new Date(date);
  due.setHours(0, 0, 0, 0);
  const distance = Math.round((due.getTime() - today.getTime()) / 86_400_000);

  if (distance < 0) return { label: `${Math.abs(distance)}d atrasado`, state: 'overdue' };
  if (distance === 0) return { label: 'Entrega hoje', state: 'soon' };
  if (distance === 1) return { label: '1 dia restante', state: 'soon' };
  return { label: `${distance} dias restantes`, state: 'neutral' };
}

function formatActivityDate(date: string) {
  return new Intl.DateTimeFormat('pt-BR', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(date));
}

function isOverdue(date: string) {
  return new Date(date).getTime() < new Date().setHours(0, 0, 0, 0);
}

function shortHost(url: string) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return url; }
}

function readErrorMessage(error: unknown, fallback: string) {
  if (error && typeof error === 'object' && 'message' in error && typeof error.message === 'string') return error.message;
  return fallback;
}

function syncLabel(status: SyncStatus) {
  if (status === 'connected') return 'Sincronizado';
  if (status === 'offline') return 'Sem conexão';
  if (status === 'error') return 'Falha na sincronização';
  return 'Conectando...';
}

function syncStatusTitle(status: SyncStatus, lastSyncedAt: string | null) {
  if (status === 'offline') return 'Sem conexão com a internet. Clique para tentar novamente.';
  if (status === 'error') return 'O canal em tempo real falhou. Clique para sincronizar os dados agora.';
  if (!lastSyncedAt) return 'Conectando ao Supabase Realtime...';
  const time = new Intl.DateTimeFormat('pt-BR', { hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(new Date(lastSyncedAt));
  return `Última sincronização às ${time}. Clique para atualizar agora.`;
}

function nativeNotificationTitle(type: AppNotification['type']) {
  if (type === 'automation_alert') return 'Automação do quadro';
  if (type === 'chat_mention') return 'Você foi mencionado';
  if (type === 'chat_message') return 'Nova mensagem';
  if (type === 'assignment') return 'Nova tarefa atribuída';
  if (type === 'comment') return 'Novo comentário';
  if (type === 'change_request') return 'Novo ajuste solicitado';
  if (type === 'task_moved') return 'Tarefa movimentada';
  if (type === 'invite_accepted') return 'Convite aceito';
  return 'Tarefa atualizada';
}
