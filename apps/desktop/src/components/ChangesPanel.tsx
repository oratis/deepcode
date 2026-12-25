// Right-side Changes panel — review findings on top, working-tree diff below.
//
// Presentational: the parent (useChanges) owns fetching, the protocol calls and
// the reducer. Every interaction is a callback so the panel is previewable and
// testable without a backend.

import { t, type Phrase } from '../lib/i18n.js';
import type { JSX } from 'react';
import {
  appliedAction,
  pendingFindings,
  type ChangedFile,
  type ChangesState,
  type ReviewFinding,
} from '../lib/changes-reducer.js';

interface ChangesPanelProps {
  state: ChangesState;
  width: number;
  actionsDisabled?: boolean;
  onRefresh: () => void;
  onToggleFile: (path: string) => void;
  onApply: (findings: ReviewFinding[]) => void;
  onRevert: (actionId: string) => void;
  onOpenFile?: (path: string) => void;
  onResizeStart: (e: React.MouseEvent) => void;
}

const PRIORITY_LABEL = ['blocker', 'high', 'medium', 'low'] as const;
const FILE_STATUS: Record<ChangedFile['status'], Phrase> = {
  added: 'added',
  modified: 'modified',
  deleted: 'deleted',
  renamed: 'renamed',
  conflicted: 'conflicted',
};

export function ChangesPanel({
  state,
  width,
  actionsDisabled = false,
  onRefresh,
  onToggleFile,
  onApply,
  onRevert,
  onOpenFile,
  onResizeStart,
}: ChangesPanelProps): JSX.Element {
  const pending = pendingFindings(state);

  return (
    <aside className="changes-panel" style={{ width: `${width}px` }} data-testid="changes-panel">
      <div className="fp-resize" onMouseDown={onResizeStart} title={t('Drag to resize')} />

      <div className="ch-head">
        <span className="ch-title">{t('Changes')}</span>
        <button type="button" className="ch-btn" onClick={onRefresh} disabled={state.loading}>
          {state.loading ? t('Refreshing…') : t('Refresh')}
        </button>
      </div>

      {state.error && <div className="ch-error">{state.error}</div>}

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
                    onClick={() => onOpenFile?.(f.path)}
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
        <h5>{t('Working tree')}</h5>
        {!state.repository ? (
          <p className="ch-empty">{t('Not a Git repository.')}</p>
        ) : state.files === null ? (
          <p className="ch-empty">{state.loading ? t('Reading…') : t('Not loaded yet.')}</p>
        ) : state.files.length === 0 ? (
          <p className="ch-empty">{t('Working tree clean.')}</p>
        ) : (
          state.files.map((f) => (
            <FileRow
              key={f.path}
              file={f}
              expanded={state.expanded.includes(f.path)}
              onToggle={() => onToggleFile(f.path)}
              onOpen={onOpenFile ? () => onOpenFile(f.path) : undefined}
            />
          ))
        )}
        {state.diffTruncated && (
          <p className="ch-empty">{t('Diff truncated — the change set exceeds the cap.')}</p>
        )}
      </section>
    </aside>
  );
}

function FileRow({
  file,
  expanded,
  onToggle,
  onOpen,
}: {
  file: ChangedFile;
  expanded: boolean;
  onToggle: () => void;
  onOpen?: () => void;
}): JSX.Element {
  return (
    <div className="ch-file">
      <div className="ch-file-head">
        <button type="button" className="ch-disclose" onClick={onToggle} aria-expanded={expanded}>
          {expanded ? '▾' : '▸'}
        </button>
        <button
          type="button"
          className="ch-path"
          onClick={onOpen ?? onToggle}
          title={onOpen ? t('Open {path}', { path: file.path }) : file.path}
        >
          {file.path}
        </button>
        <span className="ch-status">{t(FILE_STATUS[file.status])}</span>
        <span className="ch-stat add">+{file.additions}</span>
        <span className="ch-stat del">-{file.deletions}</span>
      </div>
      {expanded && (
        <div className="ch-hunks">
          {file.binary ? (
            <div className="ch-empty">{t('Binary file — no textual diff.')}</div>
          ) : file.hunks.length === 0 ? (
            <div className="ch-empty">{t('No hunks returned.')}</div>
          ) : (
            file.hunks.map((h) => (
              <div className="ch-hunk" key={h.header}>
                <div className="ch-hunk-head">{h.header}</div>
                {h.lines.map((l, i) => (
                  <div className={`ch-line ${l.kind}`} key={`${h.header}-${i}`}>
                    <span className="ch-no">{l.oldLine ?? ''}</span>
                    <span className="ch-no">{l.newLine ?? ''}</span>
                    <span className="ch-sign">
                      {l.kind === 'addition' ? '+' : l.kind === 'deletion' ? '-' : ' '}
                    </span>
                    <span className="ch-text">{l.text}</span>
                  </div>
                ))}
              </div>
            ))
          )}
          {file.truncated && <div className="ch-empty">{t('File diff truncated.')}</div>}
        </div>
      )}
    </div>
  );
}
