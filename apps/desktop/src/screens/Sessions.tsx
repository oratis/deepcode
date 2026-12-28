import { t } from '../lib/i18n.js';
import { useState, type JSX } from 'react';
import { Card, Screen } from '../components/Screen.js';
import { projectName } from '../lib/project.js';
import { selectSessions, sessionRelativeTime, sessionTitle } from '../lib/session-navigation.js';
import { useSessionList } from '../lib/use-session-list.js';
import '../components/navigation.css';

interface SessionsProps {
  onPick: (sessionId: string) => void | Promise<void>;
  onNew: () => void;
  projectPath?: string;
  activeSessionId?: string | null;
  /** Set while switching would race with something in progress; says with what. */
  lockReason?: string | null;
}

export function SessionsScreen({
  onPick,
  onNew,
  projectPath,
  activeSessionId,
  lockReason = null,
}: SessionsProps): JSX.Element {
  const { sessions, unreadable, loading, error, reload } = useSessionList(activeSessionId);
  const [filter, setFilter] = useState('');
  const [currentProjectOnly, setCurrentProjectOnly] = useState(false);
  const [openingId, setOpeningId] = useState<string | null>(null);
  const [openError, setOpenError] = useState<string | null>(null);
  const filtered = selectSessions(sessions, filter, currentProjectOnly ? projectPath : undefined);
  const locked = lockReason !== null || openingId !== null;

  async function open(id: string): Promise<void> {
    if (locked) return;
    setOpeningId(id);
    setOpenError(null);
    try {
      await onPick(id);
    } catch (cause) {
      setOpenError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setOpeningId(null);
    }
  }

  return (
    <Screen
      title={t('Sessions')}
      subtitle={t('Continue where you left off')}
      actions={
        <button type="button" className="btn btn-primary" onClick={onNew} disabled={locked}>
          {t('+ New session')}
        </button>
      }
    >
      <div className="session-browser">
        <div className="session-browser-toolbar">
          <input
            type="search"
            className="input"
            aria-label={t('Find a session')}
            placeholder={t('Search title, ID or project…')}
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setFilter('');
            }}
          />
          <button type="button" className="btn" onClick={() => void reload()}>
            {t('Refresh')}
          </button>
        </div>
        <div className="session-browser-summary">
          <span role="status">
            {loading
              ? t('Loading sessions…')
              : t('{shown} of {count} sessions', {
                  shown: filtered.length,
                  count: sessions.length,
                })}
          </span>
          {projectPath && (
            <label>
              <input
                type="checkbox"
                checked={currentProjectOnly}
                onChange={(e) => setCurrentProjectOnly(e.target.checked)}
              />
              {t('This project only')}
            </label>
          )}
        </div>
        {lockReason && (
          <p className="sb-notice" role="status">
            {lockReason}
          </p>
        )}
        {(error || openError) && (
          <div className="navigation-error" role="alert">
            <strong>
              {openError ? t('Could not open session') : t('Could not load sessions')}
            </strong>
            <span>{openError || error}</span>
            {error && (
              <button type="button" onClick={() => void reload()}>
                {t('Retry loading')}
              </button>
            )}
          </div>
        )}

        <Card flush padding={0}>
          {!loading && filtered.length === 0 && !error ? (
            <div className="session-browser-empty">
              <strong>
                {filter.trim()
                  ? t('No matching sessions')
                  : currentProjectOnly
                    ? t('No sessions for this project')
                    : t('Your next idea starts here')}
              </strong>
              <p>
                {filter.trim()
                  ? t('Search by a title, session ID or project path.')
                  : currentProjectOnly
                    ? t(
                        'Clear the project filter to find older sessions without project information.',
                      )
                    : t(
                        'Start a session to explore your project or make a change. Saved conversations appear here.',
                      )}
              </p>
              {filter || currentProjectOnly ? (
                <button
                  type="button"
                  className="btn"
                  onClick={() => {
                    setFilter('');
                    setCurrentProjectOnly(false);
                  }}
                >
                  {t('Clear filters')}
                </button>
              ) : (
                <button type="button" className="btn btn-primary" onClick={onNew} disabled={locked}>
                  {t('New session')}
                </button>
              )}
            </div>
          ) : (
            <ul
              className="session-browser-list"
              aria-label={t('Saved sessions')}
              aria-busy={loading}
            >
              {filtered.map((session) => (
                <li key={session.id}>
                  <button
                    type="button"
                    className="session-browser-row"
                    aria-current={session.id === activeSessionId ? 'page' : undefined}
                    disabled={locked}
                    onClick={() => void open(session.id)}
                  >
                    <span className="session-browser-copy">
                      <strong>{sessionTitle(session)}</strong>
                      <span title={session.cwd || undefined}>
                        {session.cwd ? projectName(session.cwd) : t('Project not recorded')}
                        <span aria-hidden="true"> · </span>
                        <span className="session-browser-id">{session.id}</span>
                      </span>
                    </span>
                    <span className="session-browser-age">
                      {openingId === session.id
                        ? t('Opening…')
                        : session.id === activeSessionId
                          ? t('Current session')
                          : sessionRelativeTime(session.updatedAt)}
                      <span aria-hidden="true"> ↗</span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </Card>
        {unreadable.length > 0 && (
          <details className="session-browser-unreadable">
            <summary>{t('{count} sessions cannot be read', { count: unreadable.length })}</summary>
            <p>
              {t('Their files are damaged, or from a newer DeepCode. Nothing was changed in them.')}
            </p>
            <ul>
              {unreadable.map(({ id, problem }) => (
                <li key={id}>
                  <code>{id}</code> {problem}
                </li>
              ))}
            </ul>
          </details>
        )}
        <p className="session-browser-hint">
          {t('Open a saved session to read its history and continue the conversation.')}
        </p>
      </div>
    </Screen>
  );
}
