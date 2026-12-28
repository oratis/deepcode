import { useState, type JSX } from 'react';
import type { ConversationStatus } from '../lib/conversation.js';
import { t, type Phrase } from '../lib/i18n.js';
import { projectName } from '../lib/project.js';
import { sameProject, sessionRelativeTime, sessionTitle } from '../lib/session-navigation.js';
import type { SessionListEntry } from '../types/global.js';

const STATUS_LABEL: Record<ConversationStatus, Phrase> = {
  approval: 'Needs approval',
  question: 'Needs an answer',
  running: 'Working',
  failed: 'Failed',
  finished: 'Finished',
};

export function statusLabel(status: ConversationStatus): string {
  return t(STATUS_LABEL[status]);
}

/** The turn is not over, so the thread's file is being written to. */
export function isRunning(status: ConversationStatus | undefined): boolean {
  return status === 'approval' || status === 'question' || status === 'running';
}

interface SessionRowProps {
  session: SessionListEntry;
  active: boolean;
  status?: ConversationStatus;
  /** Folder already named by the surroundings, so the row need not repeat it. */
  within: string;
  now: Date;
  locked: boolean;
  /** This row's own action is in progress. */
  pending: boolean;
  onOpen: () => void;
  /** False when it did not happen; the form then stays open. */
  onRename: (title: string) => Promise<boolean>;
  onFork: () => void;
  onRemove: (action: 'archive' | 'delete') => void;
}

export function SessionRow({
  session,
  active,
  status,
  within,
  now,
  locked,
  pending,
  onOpen,
  onRename,
  onFork,
  onRemove,
}: SessionRowProps): JSX.Element {
  const [title, setTitle] = useState<string | null>(null);
  const label = sessionTitle(session);
  const running = isRunning(status);
  const frozen = locked || running;
  const why = running ? t(' — available when its turn ends') : '';

  return (
    <div className={'item' + (active ? ' active' : '')}>
      {title !== null ? (
        <form
          className="sb-rename"
          onSubmit={(e) => {
            e.preventDefault();
            void onRename(title.trim()).then((renamed) => renamed && setTitle(null));
          }}
        >
          <input
            autoFocus
            aria-label={t('Session title')}
            value={title}
            placeholder={t('Session name…')}
            disabled={frozen}
            onChange={(e) => setTitle(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setTitle(null);
            }}
          />
          <div>
            <button type="submit" disabled={frozen}>
              {t('Save')}
            </button>
            <button type="button" disabled={locked} onClick={() => setTitle(null)}>
              {t('Cancel')}
            </button>
          </div>
        </form>
      ) : (
        <>
          <button
            type="button"
            className="sb-session-main"
            aria-current={active ? 'page' : undefined}
            disabled={locked}
            onClick={onOpen}
            title={`${label} · ${session.id}${session.cwd ? ` · ${session.cwd}` : ''}`}
          >
            <span className={'dot' + (status ? ` ${status}` : '')} aria-hidden="true" />
            <span className="sb-session-copy">
              <span className="label">{label}</span>
              {status && <small className={`sb-status ${status}`}>{statusLabel(status)}</small>}
              {session.cwd && !sameProject(session.cwd, within) && (
                <small>{projectName(session.cwd)}</small>
              )}
            </span>
            <span className="meta">
              {pending ? '…' : sessionRelativeTime(session.updatedAt, now)}
            </span>
          </button>
          <span className="row-actions">
            <button
              type="button"
              className="row-act"
              disabled={frozen}
              aria-label={t('Rename session {label}', { label })}
              title={t('Rename session') + why}
              onClick={() => setTitle(session.title?.trim() || '')}
            >
              ✎
            </button>
            <button
              type="button"
              className="row-act"
              disabled={frozen}
              aria-label={t('Fork session {label}', { label })}
              title={t('Fork: go on in a copy of this conversation, in the same folder') + why}
              onClick={onFork}
            >
              ⑂
            </button>
            <button
              type="button"
              className="row-act"
              disabled={frozen}
              aria-label={t('Archive session {label}', { label })}
              title={t('Archive session') + why}
              onClick={() => onRemove('archive')}
            >
              ↓
            </button>
            <button
              type="button"
              className="row-act danger"
              disabled={frozen}
              aria-label={t('Delete session {label}', { label })}
              title={t('Delete session') + why}
              onClick={() => {
                if (
                  window.confirm(
                    t('Delete session "{label}"? This permanently removes its history.', { label }),
                  )
                )
                  onRemove('delete');
              }}
            >
              ×
            </button>
          </span>
        </>
      )}
    </div>
  );
}
