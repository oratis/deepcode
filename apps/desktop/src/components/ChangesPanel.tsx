// Right-side Changes panel — the branch and what can be done with it, review
// findings, and the diff with the user's comments on it.
//
// Presentational: the parent owns fetching, the protocol calls and the state.
// Every interaction is a callback so the panel is previewable and testable
// without a backend.

import { t } from '../lib/i18n.js';
import type { JSX, ReactNode } from 'react';
import {
  appliedAction,
  pendingFindings,
  type ChangesState,
  type ChangesView,
  type ReviewFinding,
} from '../lib/changes-reducer.js';
import { placeComment } from '../lib/review-comments.js';
import type { UseReview } from '../lib/use-review.js';
import { Comment, DiffFile } from './DiffFile.js';
import './changes.css';

interface ChangesPanelProps {
  state: ChangesState;
  review: UseReview;
  width: number;
  actionsDisabled?: boolean;
  /** Commits, pushes and pull requests, where the server serves them. */
  delivery?: ReactNode;
  onRefresh: () => void;
  onView: (view: ChangesView) => void;
  onToggleFile: (path: string) => void;
  onLoadFile: (path: string) => void;
  onApply: (findings: ReviewFinding[]) => void;
  onRevert: (actionId: string) => void;
  /** With an absolute path. */
  onOpenFile: (path: string) => void;
  onSendReview: () => void;
  onResizeStart: (e: React.MouseEvent) => void;
}

const PRIORITY_LABEL = ['blocker', 'high', 'medium', 'low'] as const;
export function ChangesPanel({
  state,
  review,
  width,
  actionsDisabled = false,
  delivery,
  onRefresh,
  onView,
  onToggleFile,
  onLoadFile,
  onApply,
  onRevert,
  onOpenFile,
  onSendReview,
  onResizeStart,
}: ChangesPanelProps): JSX.Element {
  const pending = pendingFindings(state);
  const comments = review.comments.map((comment) => placeComment(comment, state.files));
  const elsewhere = comments.filter(({ path }) => !state.files?.some((f) => f.path === path));
  const open = (path: string) => onOpenFile(state.root ? `${state.root}/${path}` : path);
  // Only the newest comparison says whether this branch has a known start.
  const unknownStart = state.view === 'start' && state.files !== null && state.base !== 'start';

  return (
    <aside className="changes-panel" style={{ width: `${width}px` }} data-testid="changes-panel">
      <div className="fp-resize" onMouseDown={onResizeStart} title={t('Drag to resize')} />

      <div className="ch-head">
        <span className="ch-title">{t('Changes')}</span>
        <button type="button" className="ch-btn" onClick={onRefresh} disabled={state.loading}>
          {state.loading ? t('Refreshing…') : t('Refresh')}
        </button>
      </div>

      {state.error && (
        <div className="ch-error" role="alert">
          {state.error}
        </div>
      )}
      {delivery}

      {state.findings.length > 0 && (
        <section className="ch-section">
          <div className="ch-section-head">
            <h5>
              {pending.length > 0
                ? t('Review findings · {count} to apply', { count: pending.length })
                : t('Review findings · all applied')}
            </h5>
            {pending.length > 1 && (
              <button
                type="button"
                className="ch-btn"
                disabled={actionsDisabled}
                onClick={() => onApply(pending)}
              >
                {t('Apply all')}
              </button>
            )}
          </div>
          {state.findings.map((f) => {
            const action = appliedAction(state, f.findingId);
            const busy = state.applying.includes(f.findingId);
            return (
              <div className="ch-finding" key={f.findingId}>
                <div className="ch-finding-head">
                  <span className={`ch-prio p${f.priority}`}>
                    {t(PRIORITY_LABEL[f.priority] ?? 'note')}
                  </span>
                  <button
                    type="button"
                    className="ch-path"
                    title={t('Open {path}', { path: f.path })}
                    onClick={() => open(f.path)}
                  >
                    {f.path}
                    {f.startLine > 0 ? `:${f.startLine}` : ''}
                  </button>
                </div>
                <div className="ch-finding-title">{f.title}</div>
                {f.body && <div className="ch-finding-body">{f.body}</div>}
                <div className="ch-finding-actions">
                  {action ? (
                    <>
                      <span className="ch-applied">{t('applied')}</span>
                      <button
                        type="button"
                        className="ch-btn"
                        disabled={actionsDisabled}
                        onClick={() => onRevert(action.actionId)}
                      >
                        {t('Revert')}
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className="ch-btn primary"
                      disabled={actionsDisabled || busy || !f.replacement}
                      title={
                        f.replacement
                          ? t('Apply this finding as a normal, permission-gated turn')
                          : t('This finding has no suggested replacement to apply')
                      }
                      onClick={() => onApply([f])}
                    >
                      {busy ? t('Applying…') : t('Apply')}
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </section>
      )}

      <section className="ch-section">
        <div className="ch-section-head">
          <h5>{t('Files')}</h5>
          <div className="ch-view" role="group" aria-label={t('Compare with')}>
            <button
              type="button"
              aria-pressed={state.view === 'start'}
              title={t('Committed or not, everything since the work on this branch began')}
              onClick={() => onView('start')}
            >
              {t('Whole branch')}
            </button>
            <button
              type="button"
              aria-pressed={state.view === 'HEAD'}
              title={t('What a commit could add now')}
              onClick={() => onView('HEAD')}
            >
              {t('Not committed')}
            </button>
          </div>
        </div>
        {!state.started ? (
          <p className="ch-empty">{t('Changes show here once this session has begun.')}</p>
        ) : !state.repository ? (
          <p className="ch-empty">{t('Not a Git repository.')}</p>
        ) : state.files === null ? (
          <p className="ch-empty">{state.loading ? t('Reading…') : t('Not loaded yet.')}</p>
        ) : (
          <>
            {unknownStart && (
              <p className="ch-empty">
                {t('Where this branch began is not known, so this is what is not committed.')}
              </p>
            )}
            {state.files.length === 0 && (
              <p className="ch-empty">
                {state.base === 'start'
                  ? t('No changes on this branch.')
                  : t('Working tree clean.')}
              </p>
            )}
            {state.files.map((file) => (
              <DiffFile
                key={file.path}
                file={file}
                expanded={state.expanded.includes(file.path)}
                comments={comments.filter(({ path }) => path === file.path)}
                review={review}
                onToggle={() => onToggleFile(file.path)}
                onOpen={() => open(file.path)}
                onLoad={() => onLoadFile(file.path)}
              />
            ))}
          </>
        )}
        {state.diffTruncated && (
          <p className="ch-empty">
            {t('Too much to show at once. Files without their changes load one by one.')}
          </p>
        )}
      </section>

      {elsewhere.length > 0 && (
        <section className="ch-section">
          <h5>{t('Comments on files not listed above')}</h5>
          {elsewhere.map((comment) => (
            <div key={comment.id}>
              <code className="ch-elsewhere">{comment.path}</code>
              <Comment comment={comment} review={review} />
            </div>
          ))}
        </section>
      )}

      {comments.length > 0 && (
        <div className="ch-review" role="region" aria-label={t('Your review')}>
          <span role="status">
            {comments.length === 1
              ? t('1 comment')
              : t('{count} comments', { count: comments.length })}
          </span>
          <button type="button" className="ch-btn" onClick={review.clear}>
            {t('Discard all')}
          </button>
          <button
            type="button"
            className="ch-btn primary"
            disabled={review.draft !== null}
            title={review.draft ? t('Finish the comment you are writing first') : undefined}
            onClick={onSendReview}
          >
            {t('Send to the agent')}
          </button>
        </div>
      )}
    </aside>
  );
}
