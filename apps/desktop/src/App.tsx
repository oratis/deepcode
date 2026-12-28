// Top-level React component for desktop client.
// Spec: docs/VISUAL_DESIGN.html
// Milestone: 0.1.2 — adds project-folder flow + inspector wiring + session refresh.

import { t, useLanguage } from './lib/i18n.js';
import { models, needsDeepSeekKey } from './lib/models.js';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type JSX } from 'react';
import {
  isBlocking,
  type AttemptsStartParams,
  type WorkspaceCreateParams,
  type WorkspaceRecord,
} from '@deepcode/protocol';
import { AttentionPanel } from './components/AttentionPanel.js';
import { ChangesPanel } from './components/ChangesPanel.js';
import { DeliverySection } from './components/DeliverySection.js';
import { CommandPalette, type PaletteCommand } from './components/CommandPalette.js';
import { FilePanel } from './components/FilePanel.js';
import { GoalPanel, type GoalStart } from './components/GoalPanel.js';
import { JobsPanel } from './components/JobsPanel.js';
import { InspectorPanel } from './components/InspectorPanel.js';
import { InspectorRail } from './components/InspectorRail.js';
import { ProjectPickerOverlay } from './components/ProjectPickerOverlay.js';
import { SETTINGS_FAMILY, SettingsLayout } from './components/SettingsLayout.js';
import { isRunning } from './components/SessionRow.js';
import { Sidebar, type SidebarError } from './components/Sidebar.js';
import { UpdateBanner } from './components/UpdateBanner.js';
import { registerShortcut } from './lib/keyboard.js';
import { noticeFor, type GoalEnd } from './lib/notices.js';
import { loadPreferences } from './lib/preferences.js';
import { loadSettingsFile, setWaitingCount, showNotice } from './lib/tauri-api.js';
import type { AgentEvt } from './lib/conversation.js';
import { setActiveSessionId } from './lib/mac-session.js';
import { loadProjectPath, saveProjectPath } from './lib/project.js';
import type { DesktopAgentEvent } from './lib/protocol-agent.js';
import { isUntouched, SessionStore } from './lib/session-store.js';
import { relaunchNow, updater } from './lib/updater.js';
import { changesBadge } from './lib/changes-reducer.js';
import { placeComment, reviewMessage } from './lib/review-comments.js';
import { useChanges } from './lib/use-changes.js';
import { useDelivery } from './lib/use-delivery.js';
import { useReview } from './lib/use-review.js';
import { useFilePanel } from './lib/use-file-panel.js';
import { wantsUser } from './lib/goal.js';
import { useAttention, useCapabilities, useGoal, useJobs, useWorkspaces } from './lib/use-host.js';
import { addressOf, goesOn } from './lib/jobs.js';
import { openTerminal } from './lib/tauri-api.js';
import { useMedia } from './lib/use-media.js';
import { reasonOf } from './lib/errors.js';
import { useConversationSummary, useSessions, useSessionStatuses } from './lib/use-sessions.js';
import { workspaceAt } from './lib/workspaces.js';
import { AboutScreen } from './screens/About.js';
import { AttemptsScreen } from './screens/Attempts.js';
import { DesktopScreen } from './screens/Desktop.js';
import { MCPManagerScreen } from './screens/MCPManager.js';
import { OnboardingScreen } from './screens/Onboarding.js';
import { ModelsScreen } from './screens/Models.js';
import { PermissionsScreen } from './screens/Permissions.js';
import { PluginsScreen } from './screens/Plugins.js';
import { ReplScreen } from './screens/Repl.js';
import { SessionsScreen } from './screens/Sessions.js';
import { SettingsScreen } from './screens/Settings.js';
import { SkillsScreen } from './screens/Skills.js';
import { UsageScreen } from './screens/Usage.js';
import type { ScreenName } from './types/screens.js';

type Panel = 'attention' | 'changes' | 'files' | 'goal' | 'inspector' | 'jobs';

export function App(): JSX.Element {
  useLanguage();
  /** Or none is needed. */
  const [hasKey, setHasKey] = useState<boolean | null>(null);
  /** The user left the welcome page for a provider other than DeepSeek. */
  const choosingProvider = useRef(false);
  const [projectPath, setProjectPath] = useState<string | null | undefined>(undefined);
  const projectPathRef = useRef(projectPath);
  projectPathRef.current = projectPath;
  const update = useSyncExternalStore(updater.subscribe, updater.getState);
  const [screen, setScreen] = useState<ScreenName>('repl');
  const screenRef = useRef(screen);
  screenRef.current = screen;
  /** The attempts on the `attempts` screen. */
  const [comparing, setComparing] = useState<string | null>(null);
  const [navigationError, setNavigationError] = useState<string | null>(null);
  // Kept here because the sidebar goes away while a project is picked.
  const [sidebarError, setSidebarError] = useState<SidebarError | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadEpoch, setLoadEpoch] = useState(0);

  // Every open conversation lives in the store and keeps running there; this
  // component decides which one is drawn.
  const [store] = useState(() => new SessionStore(() => window.deepcode, localStorage));
  const activeKey = useSessions(store, (state) => state.activeKey);
  const revision = useSessions(store, (state) => state.revision);
  const activeSessionId = useSessions(
    store,
    ({ activeKey: key, conversations }) => (key && conversations[key]?.threadId) || null,
  );
  // Arrival in a conversation made for a new task goes straight to typing.
  const [focusKey, setFocusKey] = useState<string | null>(null);

  // Switching sessions is free while turns run. What still waits its turn:
  // reading a session (a second one would race it for the screen) and a review
  // action, until its turn exists. Refs, so a click before the next render
  // sees them too.
  const [switching, setSwitching] = useState(false);
  const [reviewStarting, setReviewStarting] = useState(false);
  const switchingRef = useRef(false);
  const reviewStartingRef = useRef(false);
  const lockReason = reviewStarting
    ? t('Starting the review action…')
    : switching
      ? t('Opening session…')
      : null;
  const isNavigationLocked = useCallback(
    () => switchingRef.current || reviewStartingRef.current,
    [],
  );
  // The sessions and workspace folders being changed. Only a conversation in
  // one of them has to hold still.
  const [mutating, setMutating] = useState<readonly string[]>([]);

  const capabilities = useCapabilities();
  const attention = useAttention(capabilities.attention);
  const statuses = useSessionStatuses(store, attention.items);
  const workspaces = useWorkspaces(capabilities.workspaces, revision);

  const waiting = Object.values(statuses).filter(
    (status) => status === 'approval' || status === 'question',
  ).length;
  useEffect(() => {
    setWaitingCount(waiting).catch((error) => console.warn('[dock]', String(error)));
  }, [waiting]);
  const anyRunning = Object.values(statuses).some(isRunning);
  // Before the first check, so an update cannot slip in between.
  useEffect(() => updater.setBusy(anyRunning), [anyRunning]);
  useEffect(() => void updater.start(loadPreferences().updates), []);

  // Right side is an activity bar (48 px rail) that's always present; at most
  // one panel opens to its left at a time (VS Code model). The file panel keeps
  // its tabs while another one, or none, is open.
  const [chosenPanel, setPanel] = useState<Panel | null>(null);
  // Settings need the width, and a panel is about the conversation: it waits there.
  const panel = SETTINGS_FAMILY.includes(screen) ? null : chosenPanel;
  const leaveSettings = useCallback(
    () => setScreen((now) => (SETTINGS_FAMILY.includes(now) ? 'repl' : now)),
    [],
  );
  const [paletteOpen, setPaletteOpen] = useState(false);
  // Below this width (workspace.css) a panel lies over the conversation.
  const panelCovers = useMedia('(max-width: 1180px)');
  // Right-side file panel (§3.11): opens to the left of the rail.
  const fp = useFilePanel(() => {
    setPanel('files');
    leaveSettings();
  }, projectPath);
  // Changes panel (§ review): findings + working-tree diff, same right slot.
  const activeThread = useCallback(() => store.active()?.threadId ?? null, [store]);
  const conversation = useConversationSummary(store, activeKey);
  const changes = useChanges(activeThread, conversation);
  const goal = useGoal(capabilities.goals, activeSessionId);
  const jobs = useJobs(capabilities.jobs);
  const goingOn = jobs.list.filter((job) => job.threadId === activeSessionId && goesOn(job));
  /** What the goal panel starts with. A new `id` starts it anew. */
  const [wish, setWish] = useState({ id: 0, text: '' });
  /** The sessions that a goal gives turn after turn. */
  const goalsRunning = useRef(new Set<string>());

  useEffect(
    () =>
      window.deepcode.agent.onEvent((raw) => {
        const event = raw as DesktopAgentEvent;
        const running = goalsRunning.current;
        const tell = (threadId: string, news: AgentEvt | GoalEnd): void => {
          const conversation = store.byThread(threadId);
          const notice = noticeFor(news, loadPreferences(), {
            watching:
              document.hasFocus() &&
              screenRef.current === 'repl' &&
              conversation !== undefined &&
              conversation === store.active(),
            continues: (conversation?.busy ?? false) || running.has(threadId),
          });
          if (notice) showNotice(notice).catch((error) => console.warn('[notice]', String(error)));
        };
        if (event.kind === 'event' || event.kind === 'turn_done') {
          store.receive(event as AgentEvt);
          tell(event.threadId, event as AgentEvt);
        } else if (event.kind === 'goal') {
          const { threadId, goal } = event;
          if (goal?.state === 'running') running.add(threadId);
          else if (running.delete(threadId) && goal) tell(threadId, { kind: 'goal', goal });
        } else if (event.kind === 'connected' && event.reconnected) {
          running.clear();
          store.reconnected();
        }
      }),
    [store],
  );
  useEffect(() => store.hydrate(attention.items), [store, attention.items, activeKey]);

  // The file panel reads the snapshots of the session on screen.
  const publishedSession = useRef<string | null>(null);
  useEffect(() => {
    if (publishedSession.current === activeSessionId) return;
    publishedSession.current = activeSessionId;
    setActiveSessionId(activeSessionId);
  }, [activeSessionId]);

  // Review actions start ordinary turns. Hold navigation from the click until
  // the turn exists; its events arrive before the reply does, so by then the
  // conversation knows it is busy.
  async function runReview(action: () => Promise<boolean>): Promise<void> {
    if (isNavigationLocked() || store.active()?.busy) return;
    reviewStartingRef.current = true;
    setReviewStarting(true);
    try {
      await action();
    } finally {
      reviewStartingRef.current = false;
      setReviewStarting(false);
    }
  }

  // Drag the panel's left edge to resize (320–800px, persisted by the hook).
  const onFilePanelResizeStart = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      const startX = e.clientX;
      const startW = fp.state.width;
      const move = (ev: MouseEvent): void => fp.setWidth(startW + (startX - ev.clientX));
      const up = (): void => {
        window.removeEventListener('mousemove', move);
        window.removeEventListener('mouseup', up);
      };
      window.addEventListener('mousemove', move);
      window.addEventListener('mouseup', up);
    },
    [fp.state.width, fp.setWidth],
  );

  // Clicking an active icon closes its panel.
  const filesVisible = fp.isOpen && panel === 'files';
  const changesOpen = panel === 'changes';
  const toggle = useCallback(
    (which: Panel) => {
      setPanel(panel === which ? null : which);
      leaveSettings();
    },
    [panel, leaveSettings],
  );
  const toggleFiles = useCallback(() => {
    if (fp.isOpen) toggle('files');
    else void fp.openViaPicker(); // No tabs yet — let the user pick a file.
  }, [fp.isOpen, fp.openViaPicker, toggle]);

  // Load while open rather than on mount: the diff is a Git call, and an
  // unopened panel shouldn't pay for it. Another session is another tree, and a
  // turn that ended has changed this one.
  useEffect(() => {
    if (changesOpen) void changes.refresh();
  }, [changesOpen, changes.refresh, activeKey, revision]);
  const review = useReview(activeSessionId);
  const delivery = useDelivery(changesOpen && capabilities.changes, activeSessionId, revision);
  /** Say something in the conversation on screen, and show it there. */
  function tellAgent(message: string): boolean {
    if (!activeKey || !store.handOver(activeKey, message)) return false;
    setScreen('repl');
    if (panelCovers) setPanel(null);
    return true;
  }
  function sendReview(): void {
    const { files } = changes.state;
    const placed = review.comments.map((comment) => placeComment(comment, files));
    if (tellAgent(reviewMessage(placed))) review.clear();
  }

  // Open a specific file (chat tool card / inspector recent files): surface the
  // file panel and step the inspector aside for it.
  const openFile = useCallback(
    (path: string) => {
      void fp.open(path);
    },
    [fp.open],
  );

  /** Put an empty conversation in `cwd` on screen. */
  const showDraft = useCallback(
    (cwd: string, options?: { draft?: string; fresh?: boolean }): string => {
      const key = store.startDraft({ cwd, ...options });
      setNavigationError(null);
      setProjectPath(cwd);
      setScreen('repl');
      return key;
    },
    [store],
  );

  const newSessionIn = useCallback(
    (cwd: string) => {
      if (!isNavigationLocked()) showDraft(cwd);
    },
    [showDraft, isNavigationLocked],
  );
  const startNewSession = useCallback(() => {
    if (projectPath) newSessionIn(projectPath);
  }, [newSessionIn, projectPath]);

  async function openSession(id: string): Promise<void> {
    if (isNavigationLocked()) return;
    if (id === activeSessionId) {
      setScreen('repl');
      return;
    }
    setNavigationError(null);
    switchingRef.current = true;
    setSwitching(true);
    try {
      if (!(await store.open(id, projectPath ?? undefined))) return;
      setProjectPath(store.active()!.cwd);
      setScreen('repl');
    } catch (error) {
      setNavigationError(
        t('Could not open session: {reason}. Your current conversation is still open.', {
          reason: String(error),
        }),
      );
    } finally {
      switchingRef.current = false;
      setSwitching(false);
    }
  }

  function handleSessionRemoved(id: string): void {
    store.remove(id);
    if (!store.active()) showDraft(projectPath!);
  }

  async function handleNewWorkspace(
    params: WorkspaceCreateParams,
    isWanted: () => boolean,
  ): Promise<void> {
    const before = store.active();
    const workspace = await workspaces.create(params);
    const current = store.active();
    // Creating one can take minutes. Whoever went on working keeps the screen,
    // the focus and their text; the workspace is in the sidebar.
    const field = document.activeElement?.closest('input, textarea');
    const typing = field && !field.closest('.ws-form');
    const elsewhere = isNavigationLocked() || screenRef.current !== screen;
    if (!isWanted() || typing || elsewhere || !isUntouched(before, current)) return;
    // Text typed before deciding where it should run comes along.
    const draft = current && !current.threadId && !current.busy ? current.draft : '';
    if (draft) store.edit(current!.key, { draft: '' });
    setFocusKey(showDraft(workspace.path, { draft }));
  }

  /** Have the agent propose what the goal could be. It only reads for that. */
  async function askForGoal(text: string): Promise<void> {
    if (!activeKey) return;
    const threadId = await store.threadOf(activeKey);
    await window.deepcode.goals.draft({ threadId });
    if (!(await store.send(activeKey, text, undefined, 'plan')))
      throw new Error(t('The message was not sent. See the conversation.'));
  }

  async function startGoal({ mode, ...params }: GoalStart): Promise<void> {
    if (!activeKey) return;
    const threadId = await store.threadOf(activeKey);
    const { model, effort } = store.getState().conversations[activeKey]!;
    await window.deepcode.goals.start({ ...params, threadId, input: { mode, model, effort } });
  }

  function compare(set: string): void {
    setComparing(set);
    setScreen('attempts');
  }

  /** Do the task in the composer several times over. */
  async function handleAttempts(params: AttemptsStartParams): Promise<void> {
    const from = store.active();
    const watching = (): boolean =>
      store.active()?.key === from?.key && screenRef.current === 'repl' && !isNavigationLocked();
    try {
      const { set } = await window.deepcode.attempts.start(params);
      // The text is theirs now, unless it has become another one.
      if (from && store.getState().conversations[from.key]?.draft.trim() === params.input.text)
        store.edit(from.key, { draft: '' });
      void workspaces.reload();
      if (watching()) compare(set);
    } catch (cause) {
      // The form says so, if it is still there.
      if (!watching())
        setSidebarError({ title: t('The attempts were not started'), reason: reasonOf(cause) });
      throw cause;
    }
  }

  function handleWorkspaceArchived(workspace: WorkspaceRecord): void {
    // Its folder is gone, so nothing more can run there.
    // A session that is being opened, or a project being picked, replaces it anyway.
    const leaving = isNavigationLocked() || projectPathRef.current === null;
    if (store.active()?.cwd === workspace.path && !leaving) showDraft(workspace.source);
  }

  useEffect(() => {
    setLoadError(null);
    // What is wrong with the file is for the settings screen to say.
    const settings = loadSettingsFile().catch(() => ({}));
    void Promise.all([window.deepcode.creds.load(), loadProjectPath(), settings])
      .then(([credentials, path, settings]) => {
        setHasKey(credentials.hasKey || !needsDeepSeekKey(settings));
        if (path) store.startDraft({ cwd: path });
        setProjectPath(path ?? null);
      })
      .catch((error) => setLoadError(String(error)));
  }, [loadEpoch, store]);

  // Not on the welcome screens: it would open once they are done.
  const ready = Boolean(hasKey && projectPath);
  useEffect(
    () => (ready ? registerShortcut('meta+k', () => setPaletteOpen((open) => !open)) : undefined),
    [ready],
  );

  useEffect(() => {
    const offN = registerShortcut('meta+n', startNewSession);
    const offComma = registerShortcut('meta+,', () => setScreen('settings'));
    const offSlash = registerShortcut('meta+/', () => setScreen('about'));

    return () => {
      offN();
      offComma();
      offSlash();
    };
  }, [startNewSession]);

  // ⌘\ is context-sensitive: when the file panel is showing a diff it toggles
  // split/inline (§3.11); otherwise it expands/collapses the inspector (§3.10a).
  // Re-registered when that context changes so it never reads stale state.
  useEffect(() => {
    return registerShortcut('meta+\\', () => {
      if (filesVisible && fp.state.view === 'diff') fp.toggleDiffMode();
      else toggle('inspector');
    });
  }, [filesVisible, fp.state.view, fp.toggleDiffMode, toggle]);

  async function handlePickProject(path: string): Promise<void> {
    await saveProjectPath(path);
    showDraft(path);
    if (choosingProvider.current) setScreen('models');
    choosingProvider.current = false;
  }

  if (loadError)
    return (
      <div className="app-load-error" role="alert">
        <h1>{t('Could not open DeepCode')}</h1>
        <p>{loadError}</p>
        <button
          type="button"
          className="btn btn-primary"
          onClick={() => setLoadEpoch((value) => value + 1)}
        >
          {t('Retry')}
        </button>
      </div>
    );

  // Loading state
  if (hasKey === null || projectPath === undefined) {
    return (
      <div
        style={{
          height: '100vh',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          color: 'var(--text-2)',
          background: 'var(--bg-0)',
        }}
      >
        {t('Loading…')}
      </div>
    );
  }

  // Pre-onboarding: standalone hero — no shell.
  if (!hasKey) {
    return (
      <OnboardingScreen
        onComplete={() => setHasKey(true)}
        onOther={() => {
          choosingProvider.current = true;
          setScreen('models');
          setHasKey(true);
        }}
      />
    );
  }

  // No project picked yet → folder picker overlay
  if (!projectPath || !activeKey) {
    return <ProjectPickerOverlay onPicked={handlePickProject} />;
  }

  // Main shell: 3-column grid. The right column is a 48 px rail by default and
  // a 320 px panel when expanded — the `inspector-open` modifier widens the
  // grid track so the panel squeezes the chat stream rather than overlaying it.
  const workspace = workspaceAt(workspaces.list, projectPath);
  const planCount = conversation.todos.filter((t) => t.status !== 'completed').length;
  const usedTokens = conversation.contextTokens;
  const contextFill =
    usedTokens > 0 ? usedTokens / models().contextWindow(conversation.model) : undefined;

  // The rail is always the last 64px column. A panel (file OR inspector) opens
  // to its left, widening the grid so it squeezes chat rather than overlaying.
  const attentionShowing = capabilities.attention && panel === 'attention';
  const goalShowing = capabilities.goals && panel === 'goal';
  const jobsShowing = capabilities.jobs && panel === 'jobs';
  const inspectorShowing = panel === 'inspector';
  // The Changes panel reuses the file panel's wider grid track — it shows diff
  // hunks and needs the same room.
  const shellClass =
    'app-shell' +
    (filesVisible || changesOpen
      ? ' file-open'
      : inspectorShowing || attentionShowing || goalShowing || jobsShowing
        ? ' inspector-open'
        : '');
  // Name of the right-side panel currently showing — surfaced in the otherwise
  // empty macOS titlebar strip so the rail toggles gain a visible, labeled echo.
  const activePanelName = filesVisible
    ? t('Files')
    : changesOpen
      ? t('Changes')
      : inspectorShowing
        ? t('Inspector')
        : attentionShowing
          ? t('Needs me')
          : goalShowing
            ? t('Goal')
            : jobsShowing
              ? t('Jobs')
              : null;

  const switchProject = (): void => {
    if (!isNavigationLocked()) setProjectPath(null);
  };
  const commands: PaletteCommand[] = [
    { title: 'New session', keys: '⌘N', run: startNewSession },
    ...(conversation.busy
      ? [{ title: 'Stop this turn', keys: '⌘.', run: () => void store.stop(activeKey) } as const]
      : []),
    ...(capabilities.attention
      ? [{ title: 'Show or hide Needs me', run: () => toggle('attention') } as const]
      : []),
    ...(capabilities.goals
      ? [{ title: 'Show or hide the goal', run: () => toggle('goal') } as const]
      : []),
    ...(capabilities.jobs
      ? [{ title: 'Show or hide jobs', run: () => toggle('jobs') } as const]
      : []),
    { title: 'Show or hide changes', run: () => toggle('changes') },
    { title: 'Show or hide files', run: toggleFiles },
    { title: 'Show or hide the inspector', run: () => toggle('inspector') },
    {
      title: 'Open the folder in Terminal',
      run: () =>
        void openTerminal(projectPath).catch((cause) =>
          setNavigationError(t('Could not open it: {error}', { error: reasonOf(cause) })),
        ),
    },
    { title: 'All sessions', run: () => setScreen('sessions') },
    { title: 'Switch to another folder', run: switchProject },
  ];

  return (
    <div className={shellClass}>
      {paletteOpen && (
        <CommandPalette
          statuses={statuses}
          activeSessionId={activeSessionId}
          commands={commands}
          onOpenSession={(id) => void openSession(id)}
          onOpenSettings={setScreen}
          onClose={() => setPaletteOpen(false)}
        />
      )}
      {activePanelName && (
        <div className="titlebar-status" aria-hidden="true">
          {activePanelName}
        </div>
      )}
      <Sidebar
        projectPath={projectPath}
        activeSessionId={activeSessionId}
        statuses={statuses}
        refreshKey={revision}
        lockReason={lockReason}
        actionError={sidebarError}
        onActionError={setSidebarError}
        workspaces={capabilities.workspaces ? workspaces : undefined}
        onMutation={(target, running) =>
          setMutating((all) => (running ? [...all, target] : all.filter((t) => t !== target)))
        }
        onBrowseSessions={() => setScreen('sessions')}
        onPickSession={openSession}
        onNewSession={startNewSession}
        onNewSessionIn={newSessionIn}
        onNewWorkspace={handleNewWorkspace}
        onWorkspaceArchived={handleWorkspaceArchived}
        onCompare={compare}
        onSwitchProject={switchProject}
        onFind={() => setPaletteOpen(true)}
        onSessionRemoved={handleSessionRemoved}
      />
      <main className="chat-main" aria-label={t('DeepCode workspace')}>
        <UpdateBanner
          state={update}
          busy={anyRunning}
          onInstall={() => void updater.install()}
          onRelaunch={relaunchNow}
        />
        {navigationError && (
          <div className="navigation-error" role="alert">
            {navigationError}
            <button
              type="button"
              onClick={() => setNavigationError(null)}
              aria-label={t('Dismiss session error')}
            >
              ×
            </button>
          </div>
        )}
        {screen !== 'repl' && (
          <div className="workspace-back">
            <button type="button" onClick={() => setScreen('repl')}>
              {t('← Back to conversation')}
            </button>
            {conversation.busy && (
              <span role="status">{t('A turn is active · return to respond or stop')}</span>
            )}
          </div>
        )}
        <div
          className="conversation-view"
          inert={
            lockReason !== null ||
            mutating.some((target) => target === activeSessionId || target === projectPath)
          }
          hidden={screen !== 'repl'}
          key={activeKey}
        >
          <ReplScreen
            store={store}
            conversationKey={activeKey}
            projectPath={projectPath}
            workspace={workspace}
            canRewind={capabilities.rewind}
            canSteer={capabilities.steering}
            jobs={{
              count: goingOn.length,
              addresses: goingOn.flatMap((job) => addressOf(job) ?? []),
              onShow: () => setPanel('jobs'),
            }}
            onAttempts={capabilities.attempts ? handleAttempts : undefined}
            onGoal={
              capabilities.goals
                ? (text) => {
                    setWish(({ id }) => ({ id: id + 1, text }));
                    setPanel('goal');
                  }
                : undefined
            }
            focusComposer={activeKey === focusKey}
            onNavigate={setScreen}
            onClear={() => showDraft(projectPath, { fresh: true })}
            onOpenFile={openFile}
            onOpenSession={(id) => void openSession(id)}
          />
        </div>
        {screen === 'sessions' && (
          <SessionsScreen
            projectPath={projectPath}
            activeSessionId={activeSessionId}
            lockReason={lockReason}
            onPick={openSession}
            onNew={startNewSession}
          />
        )}
        {screen === 'attempts' && comparing && (
          <AttemptsScreen
            key={comparing}
            set={comparing}
            onOpenSession={(id) => void openSession(id)}
            onPutAway={(workspace) => {
              void workspaces.reload();
              handleWorkspaceArchived(workspace);
              // That may have put another conversation on screen.
              setScreen('attempts');
            }}
          />
        )}
        {SETTINGS_FAMILY.includes(screen) && (
          <SettingsLayout active={screen} onChange={setScreen}>
            {renderSettingsPane(screen, activeSessionId, projectPath)}
          </SettingsLayout>
        )}
      </main>
      {changesOpen ? (
        <ChangesPanel
          state={changes.state}
          review={review}
          actionsDisabled={lockReason !== null || conversation.busy}
          width={fp.state.width}
          delivery={
            capabilities.changes && (
              <DeliverySection
                key={activeSessionId}
                delivery={delivery}
                uncommitted={changes.state.uncommitted}
                busy={conversation.busy}
                onChanged={() => void changes.refresh()}
                onHandOver={tellAgent}
              />
            )
          }
          onRefresh={() => {
            void changes.refresh();
            void delivery.refresh();
          }}
          onView={changes.setView}
          onToggleFile={changes.toggleFile}
          onLoadFile={(path) => void changes.loadFile(path)}
          onApply={(findings) => void runReview(() => changes.apply(findings))}
          onRevert={(actionId) => void runReview(() => changes.revert(actionId))}
          onOpenFile={openFile}
          onSendReview={sendReview}
          onResizeStart={onFilePanelResizeStart}
        />
      ) : filesVisible ? (
        <FilePanel
          tabs={fp.state.tabs}
          activeIndex={fp.state.activeIndex}
          view={fp.state.view}
          diffMode={fp.state.diffMode}
          width={fp.state.width}
          onSelectTab={fp.select}
          onCloseTab={fp.close}
          onSelectView={fp.setView}
          onToggleDiffMode={fp.toggleDiffMode}
          onSelectHistory={fp.selectHistory}
          onResizeStart={onFilePanelResizeStart}
        />
      ) : attentionShowing ? (
        <AttentionPanel
          attention={attention}
          workspaces={workspaces.list}
          activeSessionId={screen === 'repl' && !panelCovers ? activeSessionId : null}
          onReply={(item, reply) => store.resolve(item, reply)}
          onOpen={(id) => {
            if (panelCovers) setPanel(null);
            void openSession(id);
          }}
          onCollapse={() => setPanel(null)}
        />
      ) : goalShowing ? (
        <GoalPanel
          key={`${activeKey} ${wish.id}`}
          state={goal}
          wish={wish.text}
          busy={conversation.busy}
          mode={conversation.mode}
          model={conversation.model}
          onAsk={askForGoal}
          onStart={startGoal}
          onStop={async () =>
            void (await window.deepcode.goals.stop({ threadId: activeSessionId! }))
          }
          onClose={async (reached) =>
            void (await window.deepcode.goals.close({ threadId: activeSessionId!, reached }))
          }
          onCollapse={() => setPanel(null)}
        />
      ) : jobsShowing ? (
        <JobsPanel
          jobs={jobs}
          threadId={activeSessionId}
          onOpen={(id) => {
            if (panelCovers) setPanel(null);
            void openSession(id);
          }}
          onCollapse={() => setPanel(null)}
        />
      ) : inspectorShowing ? (
        <InspectorPanel
          projectPath={projectPath}
          data={conversation}
          focusSection={null}
          onCollapse={() => setPanel(null)}
          onOpenFile={openFile}
        />
      ) : null}
      <InspectorRail
        attention={
          capabilities.attention
            ? {
                active: attentionShowing,
                waiting: attention.items.filter(isBlocking).length,
                onToggle: () => toggle('attention'),
              }
            : undefined
        }
        goal={
          capabilities.goals
            ? {
                active: goalShowing,
                state:
                  goal.goal?.state === 'running'
                    ? 'running'
                    : goal.goal && wantsUser(goal.goal)
                      ? 'waiting'
                      : null,
                onToggle: () => toggle('goal'),
              }
            : undefined
        }
        jobs={
          capabilities.jobs
            ? {
                active: jobsShowing,
                running: jobs.list.filter(({ state }) => state === 'running').length,
                onToggle: () => toggle('jobs'),
              }
            : undefined
        }
        inspectorActive={inspectorShowing}
        filesActive={filesVisible}
        changesActive={changesOpen}
        settingsActive={SETTINGS_FAMILY.includes(screen)}
        planCount={planCount}
        contextFill={contextFill}
        changesCount={changesBadge(changes.state)}
        onToggleInspector={() => toggle('inspector')}
        onToggleFiles={toggleFiles}
        onToggleChanges={() => toggle('changes')}
        onSettings={() => setScreen('settings')}
      />
    </div>
  );
}

/** The right-hand pane for a settings-family screen (hosted by SettingsLayout). */
function renderSettingsPane(screen: ScreenName, threadId: string | null, cwd: string): JSX.Element {
  switch (screen) {
    case 'plugins':
      return <PluginsScreen />;
    case 'skills':
      return <SkillsScreen />;
    case 'desktop':
      return <DesktopScreen />;
    case 'models':
      return <ModelsScreen />;
    case 'usage':
      return <UsageScreen />;
    case 'permissions':
      return <PermissionsScreen />;
    case 'mcp':
      return <MCPManagerScreen threadId={threadId} cwd={cwd} />;
    case 'about':
      return <AboutScreen />;
    case 'settings':
    default:
      return <SettingsScreen />;
  }
}
