import { t } from '../lib/i18n.js';
import { useRef, useState, type JSX } from 'react';
import type { WorkspaceCreateParams, WorkspaceRecord } from '@deepcode/protocol';
import { reasonOf } from '../lib/errors.js';
import { projectName } from '../lib/project.js';
import {
  SESSION_BUCKETS,
  sameProject,
  selectSessions,
  sessionBucket,
} from '../lib/session-navigation.js';
import type { SessionStatuses } from '../lib/session-store.js';
import { sessionSetTitle } from '../lib/tauri-api.js';
import type { Workspaces } from '../lib/use-host.js';
import { useSessionList } from '../lib/use-session-list.js';
import {
  belongsToProject,
  groupByWorkspace,
  isUsable,
  newWorkspaceSource,
  workspaceAt,
  workspaceNotice,
  workspaceProgress,
} from '../lib/workspaces.js';
import type { SessionListEntry } from '../types/global.js';
import { BrandMark } from './BrandMark.js';
import { IconBranch } from './icons.js';
import { NewWorkspaceForm } from './NewWorkspaceForm.js';
import { SessionRow, isRunning } from './SessionRow.js';
import './navigation.css';

export interface SidebarError {
  title: string;
  reason: string;
}

interface SidebarProps {
  projectPath: string;
  activeSessionId: string | null;
  /** What sessions are doing, on screen or not. */
  statuses: SessionStatuses;
  /** Changes when the session index is worth re-reading. */
  refreshKey: string | number;
  onPickSession: (id: string) => void | Promise<void>;
  onNewSession: () => void;
  onSwitchProject: () => void;
  onSessionRemoved: (id: string) => void;
  onBrowseSessions: () => void;
  /** Open ⌘K. */
  onFind: () => void;
  /** A session or workspace folder is being changed: no turn may start in it meanwhile. */
  onMutation: (target: string, running: boolean) => void;
  /** What went wrong last, also if the sidebar was not on screen then. */
  actionError: SidebarError | null;
  onActionError: (error: SidebarError | null) => void;
  /** Set while switching would race with something in progress; says with what. */
  lockReason: string | null;
  /** Absent when the app-server does not serve workspaces. */
  workspaces?: Workspaces;
  onNewSessionIn: (cwd: string) => void;
  onNewWorkspace: (params: WorkspaceCreateParams, isWanted: () => boolean) => Promise<void>;
  onWorkspaceArchived: (workspace: WorkspaceRecord) => void;
  /** Put the attempts of a set next to each other. */
  onCompare: (set: string) => void;
}

export function Sidebar({
  projectPath,
  activeSessionId,
  statuses,
  refreshKey,
  onPickSession,
  onNewSession,
  onSwitchProject,
  onSessionRemoved,
  onBrowseSessions,
  onFind,
  onMutation,
  actionError,
  onActionError: setActionError,
  lockReason,
  workspaces,
  onNewSessionIn,
  onNewWorkspace,
  onWorkspaceArchived,
  onCompare,
}: SidebarProps): JSX.Element {
  const { sessions, loading, error, reload } = useSessionList(
    `${activeSessionId}:${refreshKey}`,
    8_000,
  );
  const [query, setQuery] = useState('');
  const [currentProjectOnly, setCurrentProjectOnly] = useState(false);
  const [creatingWorkspace, setCreatingWorkspace] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [archiving, setArchiving] = useState<readonly string[]>([]);
  const actionPending = useRef(false);
  const locked = lockReason !== null || pendingId !== null;

  const list = workspaces?.list ?? [];
  const workspace = workspaceAt(list, projectPath);
  const source = newWorkspaceSource(list, projectPath);
  const searching = query.trim() !== '';
  const { groups, rest } = groupByWorkspace(list, selectSessions(sessions, query));
  const visibleGroups = groups.filter(
    (group) =>
      (!currentProjectOnly || belongsToProject(group.workspace, source)) &&
      (!searching || group.sessions.length > 0 || matches(group.workspace, query)),
  );
  const others = currentProjectOnly
    ? rest.filter(({ cwd }) => sameProject(cwd, projectPath) || sameProject(cwd, source))
    : rest;
  const now = new Date();

  /** `mutates` is the session the action changes. False when it did not happen. */
  async function runAction(
    id: string,
    action: () => void | Promise<void>,
    { mutates }: { mutates?: string } = {},
  ): Promise<boolean> {
    if (locked || actionPending.current) return false;
    actionPending.current = true;
    setPendingId(id);
    setActionError(null);
    setNotice(null);
    if (mutates) onMutation(mutates, true);
    try {
      await action();
      return true;
    } catch (cause) {
      setActionError({ title: t('Session action failed'), reason: reasonOf(cause) });
      return false;
    } finally {
      actionPending.current = false;
      setPendingId(null);
      if (mutates) onMutation(mutates, false);
    }
  }

  async function removeSession(id: string, action: 'archive' | 'delete'): Promise<void> {
    await window.deepcode.sessions[action]({ id });
    onSessionRemoved(id);
    await reload();
  }

  /** Git may need minutes for this, so only the workspace itself is locked. */
  async function archiveWorkspace(target: WorkspaceRecord): Promise<void> {
    setArchiving((ids) => [...ids, target.id]);
    setActionError(null);
    setNotice(null);
    onMutation(target.path, true);
    try {
      const { keptBranch } = await workspaces!.archive(target.id);
      setNotice(
        t('Archived {name}. Branch {branch} is kept.', { name: target.name, branch: keptBranch }),
      );
      onWorkspaceArchived(target);
    } catch (cause) {
      setActionError({
        title: t('{name} was not archived', { name: target.name }),
        reason: reasonOf(cause),
      });
    } finally {
      setArchiving((ids) => ids.filter((id) => id !== target.id));
      onMutation(target.path, false);
    }
  }

  const row = (session: SessionListEntry, within: string, frozen = locked): JSX.Element => (
    <SessionRow
      key={session.id}
      session={session}
      active={session.id === activeSessionId}
      status={statuses[session.id]}
      within={within}
      now={now}
      locked={frozen}
      pending={pendingId === session.id}
      onOpen={() => void runAction(session.id, () => onPickSession(session.id))}
      onRename={(title) =>
        runAction(
          session.id,
          async () => {
            await sessionSetTitle(session.id, title);
            await reload();
          },
          { mutates: session.id },
        )
      }
      onFork={() =>
        void runAction(
          session.id,
          async () => {
            const { id } = await window.deepcode.sessions.fork({ id: session.id });
            await reload();
            await onPickSession(id);
          },
          { mutates: session.id },
        )
      }
      onRemove={(action) =>
        void runAction(session.id, () => removeSession(session.id, action), {
          mutates: session.id,
        })
      }
    />
  );

  return (
    <aside className="sidebar session-navigation" aria-label={t('Session navigation')}>
      <div className="brand-row">
        <BrandMark />
        <span className="name">DeepCode</span>
        <button
          type="button"
          className="sb-find"
          onClick={onFind}
          title={t('Go to…')}
          aria-label={t('Go to…')}
        >
          <kbd>⌘K</kbd>
        </button>
      </div>

      <div className="sb-project" title={projectPath}>
        <svg
          className="sb-project-icon"
          width="16"
          height="16"
          viewBox="0 0 20 20"
          fill="none"
          aria-hidden="true"
        >
          <path
            d="M2.5 5.5h6l2 2h7v8.5h-15z"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinejoin="round"
          />
        </svg>
        <span className="sb-project-name">
          <small>
            {workspace ? t('Workspace of {name}', { name: projectName(source) }) : t('Project')}
          </small>
          {workspace?.name ?? projectName(projectPath)}
        </span>
        <button
          type="button"
          className="sb-project-switch"
          onClick={onSwitchProject}
          disabled={locked}
          aria-label={t('Switch project folder')}
          title={t('Switch to another folder')}
        >
          ⇄
        </button>
      </div>

      <button type="button" className="new-btn" onClick={onNewSession} disabled={locked}>
        <span>{t('+ New session')}</span>
        <kbd>⌘N</kbd>
      </button>
      {workspaces &&
        (creatingWorkspace ? (
          <NewWorkspaceForm
            source={source}
            onCreate={onNewWorkspace}
            onFailure={(reason) =>
              setActionError({ title: t('The workspace was not created'), reason })
            }
            onClose={() => setCreatingWorkspace(false)}
          />
        ) : (
          <button
            type="button"
            className="ws-new"
            disabled={locked}
            onClick={() => setCreatingWorkspace(true)}
          >
            <IconBranch /> {t('New session in a new workspace')}
          </button>
        ))}

      <div className="sb-list-heading">
        <span>
          {t('Sessions')} <span className="sb-count">{sessions.length}</span>
        </span>
        <button type="button" onClick={onBrowseSessions}>
          {t('All sessions ↗')}
        </button>
      </div>

      <div className="sb-search">
        <span className="sb-search-icon" aria-hidden="true">
          ⌕
        </span>
        <input
          type="search"
          aria-label={t('Search sessions')}
          placeholder={t('Search sessions')}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') setQuery('');
          }}
          spellCheck={false}
        />
        {query && (
          <button
            type="button"
            className="sb-search-clear"
            onClick={() => setQuery('')}
            aria-label={t('Clear session search')}
          >
            ×
          </button>
        )}
      </div>
      <label className="sb-project-filter">
        <input
          type="checkbox"
          checked={currentProjectOnly}
          onChange={(e) => setCurrentProjectOnly(e.target.checked)}
        />
        {t('This project only')}
      </label>

      {(lockReason ?? notice) && (
        <p className="sb-notice" role="status">
          {lockReason ?? notice}
        </p>
      )}
      {(error || actionError || workspaces?.error) && (
        <div className="navigation-error" role="alert">
          <strong>
            {actionError
              ? actionError.title
              : error
                ? t('Could not refresh sessions')
                : t('Could not refresh workspaces')}
          </strong>
          <span>{actionError?.reason ?? error ?? workspaces?.error}</span>
          {actionError ? (
            <button type="button" onClick={() => setActionError(null)}>
              {t('Dismiss')}
            </button>
          ) : (
            <button
              type="button"
              onClick={() => {
                void reload();
                void workspaces?.reload();
              }}
            >
              {t('Retry loading')}
            </button>
          )}
        </div>
      )}

      <nav className="sb-session-list" aria-label={t('Sessions')} aria-busy={loading}>
        {loading && (
          <p className="sb-empty" role="status">
            {t('Loading sessions…')}
          </p>
        )}
        {visibleGroups.map((group) => {
          const { id, name, branch, path, port, attempt } = group.workspace;
          const comparable =
            attempt &&
            groups.filter(({ workspace: of }) => of.attempt?.set === attempt.set).length > 1;
          const flag = workspaceNotice(group.workspace);
          const progress = workspaceProgress(workspaces?.status[id]);
          const running = group.sessions.some((session) => isRunning(statuses[session.id]));
          const archivable = group.workspace.state !== 'creating';
          const leaving = archiving.includes(id);
          return (
            <section key={id} className="ws-group" aria-label={t('Workspace {name}', { name })}>
              <div
                className="ws-head"
                title={`${path}${port ? t(' · ports from {port}', { port }) : ''}`}
              >
                <h2>{name}</h2>
                <span className="ws-actions">
                  <button
                    type="button"
                    disabled={locked || leaving || !isUsable(group.workspace)}
                    aria-label={t('New session in workspace {name}', { name })}
                    title={t('New session here')}
                    onClick={() => onNewSessionIn(path)}
                  >
                    +
                  </button>
                  <button
                    type="button"
                    disabled={locked || leaving || running || !archivable}
                    aria-label={t('Archive workspace {name}', { name })}
                    title={
                      running
                        ? t('Archive workspace — available when its turns end')
                        : t('Archive workspace')
                    }
                    onClick={() => {
                      if (
                        window.confirm(
                          t(
                            'Archive workspace "{name}"? Its folder is removed and branch {branch} is kept.',
                            { name, branch },
                          ),
                        )
                      )
                        void archiveWorkspace(group.workspace);
                    }}
                  >
                    ↓
                  </button>
                </span>
                <span className="ws-branch" title={branch}>
                  <IconBranch size={11} />
                  <span>{branch}</span>
                </span>
                {comparable && (
                  <span className="ws-attempt">
                    {t('Attempt {number} of {count}', {
                      number: attempt.number,
                      count: attempt.of,
                    })}
                    <button type="button" onClick={() => onCompare(attempt.set)}>
                      {t('Compare')}
                    </button>
                  </span>
                )}
                {progress && <span className="ws-progress">{progress}</span>}
                {leaving ? (
                  <span className="ws-flag info">{t('Archiving…')}</span>
                ) : (
                  flag && (
                    <span className={`ws-flag ${flag.tone}`} title={flag.text}>
                      {flag.label}
                    </span>
                  )
                )}
              </div>
              {group.sessions.length > 0 ? (
                group.sessions.map((session) => row(session, path, locked || leaving))
              ) : (
                <p className="ws-empty">{t('No sessions yet')}</p>
              )}
            </section>
          );
        })}
        {visibleGroups.length > 0 && !searching && (
          <div className="ws-rest">
            <h2>{t('Outside workspaces')}</h2>
            <button
              type="button"
              disabled={locked}
              aria-label={t('New session in {name}', { name: projectName(source) })}
              title={t('New session in {name}', { name: source })}
              onClick={() => onNewSessionIn(source)}
            >
              +
            </button>
          </div>
        )}
        {!loading && visibleGroups.length === 0 && others.length === 0 && !error && (
          <div className="sb-empty" role="status">
            <strong>
              {searching
                ? t('No matching sessions')
                : currentProjectOnly
                  ? t('No sessions for this project')
                  : t('Start your first session')}
            </strong>
            <span>
              {searching
                ? t('Try a title, session ID or project path.')
                : currentProjectOnly
                  ? t('Clear the project filter to include older sessions without a project.')
                  : t('Ask DeepCode to explore, plan or make a change.')}
            </span>
          </div>
        )}
        {SESSION_BUCKETS.map((bucket) => {
          const rows = others.filter((session) => sessionBucket(session.updatedAt, now) === bucket);
          if (!rows.length) return null;
          return (
            <section key={bucket} aria-label={t(bucket)}>
              <h2 className="section-title">
                {t(bucket)}
                <span>{rows.length}</span>
              </h2>
              {rows.map((session) => row(session, projectPath))}
            </section>
          );
        })}
      </nav>
    </aside>
  );
}

function matches({ name, branch }: WorkspaceRecord, query: string): boolean {
  const text = `${name} ${branch}`.toLocaleLowerCase();
  return query
    .trim()
    .toLocaleLowerCase()
    .split(/\s+/)
    .every((term) => text.includes(term));
}
