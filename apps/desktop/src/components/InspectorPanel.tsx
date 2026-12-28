// Right-column expanded inspector (320 px).
// Design spec screen #3 — the panel that the 48 px rail expands into when the
// user clicks ‹ or presses ⌘\. Five sections, top to bottom:
//   ▤ Plan          — the agent's TodoWrite list, with a pending count
//   ◐ Context        — token usage, same bar as the composer's .ctx-bar
//   ¥ Usage          — tokens and cost of this conversation
//   📁 Recent files  — files touched by Write/Edit this conversation
//   ⓘ Session info   — project / path / model / mode
//
// All data comes from the InspectorData the parent (App) maintains; this
// component is purely presentational. Sections with no data show an honest
// empty state rather than a placeholder — per HANDOFF: no fake sections.

import { t, type Phrase } from '../lib/i18n.js';
import { useEffect, useRef, useState, type JSX } from 'react';
import { modeLabel } from '../lib/choices.js';
import { reasonOf } from '../lib/errors.js';
import { models } from '../lib/models.js';
import { projectName } from '../lib/project.js';
import { cachedShare, costText } from '../lib/spend.js';
import { openTerminal } from '../lib/tauri-api.js';
import type { InspectorData, InspectorSection } from '../types/inspector.js';

const STEP: Record<InspectorData['todos'][number]['status'], Phrase> = {
  completed: 'Done: {step}',
  in_progress: 'In progress: {step}',
  pending: 'To do: {step}',
};

interface InspectorPanelProps {
  projectPath: string;
  data: InspectorData;
  /** Collapse back to the 48 px rail (the › button / ⌘\). */
  onCollapse: () => void;
  /**
   * Section to scroll into view when the panel opens — set when the user
   * clicked one of the rail's hint icons (▤/◐/📁/ⓘ) rather than the chevron.
   */
  focusSection?: InspectorSection | null;
  /** Open a recent file in the right-side file panel (§3.11). */
  onOpenFile?: (path: string) => void;
}

export function InspectorPanel({
  projectPath,
  data,
  onCollapse,
  focusSection,
  onOpenFile,
}: InspectorPanelProps): JSX.Element {
  const { contextTokens: usedTokens, spent, model, mode, recentFiles, todos } = data;

  const contextWindow = models().contextWindow(model);
  const fillPct = Math.min(100, (usedTokens / contextWindow) * 100);

  const pending = todos.filter((t) => t.status !== 'completed').length;

  // Scroll the requested section to the top when the panel opens via a rail
  // hint icon. The header is sticky so the heading lands just below it.
  const rootRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!focusSection) return;
    const el = rootRef.current?.querySelector(`[data-section="${focusSection}"]`);
    el?.scrollIntoView({ block: 'start', behavior: 'smooth' });
  }, [focusSection]);

  return (
    <aside className="inspector" ref={rootRef} aria-label={t('Session inspector')}>
      <div className="inspector-head">
        <span className="inspector-title">{t('Inspector')}</span>
        <button
          type="button"
          className="rail-btn"
          title={t('Collapse inspector (⌘\\)')}
          aria-label={t('Collapse inspector')}
          onClick={onCollapse}
        >
          ›
        </button>
      </div>

      {/* ── ▤ Plan ─────────────────────────────────────────────── */}
      <h5 data-section="plan">
        ▤ {pending > 0 ? t('Plan · {pending} pending', { pending }) : t('Plan')}
      </h5>
      {todos.length === 0 ? (
        <p className="insp-empty">{t('No plan yet — the agent hasn’t written a todo list.')}</p>
      ) : (
        <div className="todo-list" role="list" aria-label={t('Plan items')}>
          {todos.map((todo, i) => (
            <div
              key={i}
              role="listitem"
              className={
                'todo-item' +
                (todo.status === 'completed'
                  ? ' done'
                  : todo.status === 'in_progress'
                    ? ' active'
                    : '')
              }
              aria-label={t(STEP[todo.status], { step: todo.content })}
            >
              <span className="check" aria-hidden="true" />
              <span className="label">
                {todo.status === 'in_progress' ? todo.activeForm : todo.content}
              </span>
            </div>
          ))}
        </div>
      )}

      {/* ── ◐ Context ──────────────────────────────────────────── */}
      <h5 data-section="context">{t('◐ Context')}</h5>
      <div className="ctx-bar">
        <span>
          {usedTokens.toLocaleString()} / {contextWindow.toLocaleString()}
        </span>
        <div
          className="progress"
          role="progressbar"
          aria-label={t('Context usage')}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Number(fillPct.toFixed(1))}
          aria-valuetext={t('{used} of {window} tokens', {
            used: usedTokens.toLocaleString(),
            window: contextWindow.toLocaleString(),
          })}
        >
          <div className="fill" style={{ width: `${fillPct}%` }} />
        </div>
        <span>{fillPct.toFixed(1)}%</span>
      </div>

      {/* ── ¥ Usage ────────────────────────────────────────────── */}
      <h5 data-section="usage">{t('¥ Usage')}</h5>
      <div className="insp-row">
        <span className="k">{t('Input')}</span>
        <span className="v">
          {t('{count} · {percent}% cached', {
            count: spent.inputTokens.toLocaleString(),
            percent: Math.round(cachedShare(spent) * 100),
          })}
        </span>
      </div>
      <div className="insp-row">
        <span className="k">{t('Output')}</span>
        <span className="v">
          {spent.outputTokens.toLocaleString()}
          {spent.reasoningTokens > 0 &&
            t(' · {count} thinking', { count: spent.reasoningTokens.toLocaleString() })}
        </span>
      </div>
      <div className="insp-row">
        <span className="k">{t('Cost, estimated')}</span>
        <span className="v">{costText(spent)}</span>
      </div>
      {spent.unrecordedTurns > 0 && (
        <p className="insp-empty">
          {t('Not recorded for {count} of the turns, so there was more.', {
            count: spent.unrecordedTurns,
          })}
        </p>
      )}

      {/* ── 📁 Recent files ────────────────────────────────────── */}
      <h5 data-section="files">{t('📁 Recent files')}</h5>
      {recentFiles.length === 0 ? (
        <p className="insp-empty">{t('No files written or edited yet.')}</p>
      ) : (
        <div className="recent-files">
          {recentFiles.map((f) =>
            onOpenFile ? (
              <button
                type="button"
                className="recent-file"
                key={f}
                title={t('Open {path}', { path: f })}
                aria-label={t('Open {path}', { path: f })}
                onClick={() => onOpenFile(f)}
                style={{ textAlign: 'left' }}
              >
                <span className="name">{basename(f)}</span>
                <span className="dir">{dirname(f)}</span>
              </button>
            ) : (
              <div className="recent-file" key={f} title={f}>
                <span className="name">{basename(f)}</span>
                <span className="dir">{dirname(f)}</span>
              </div>
            ),
          )}
        </div>
      )}

      {/* ── ⓘ Session info ─────────────────────────────────────── */}
      <h5 data-section="session">{t('ⓘ Session info')}</h5>
      <div className="insp-row">
        <span className="k">{t('Project')}</span>
        <span className="v">{projectName(projectPath)}</span>
      </div>
      <div className="insp-row">
        <span className="k">{t('Path')}</span>
        <span className="v" title={projectPath}>
          {abbreviatePath(projectPath)}
        </span>
      </div>
      <OpenInTerminal folder={projectPath} />
      <div className="insp-row">
        <span className="k">{t('Model')}</span>
        <span className="v">{model}</span>
      </div>
      <div className="insp-row">
        <span className="k">{t('Mode')}</span>
        <span className="v">{modeLabel(mode)}</span>
      </div>
    </aside>
  );
}

/** For what the user wants to run in there. */
function OpenInTerminal({ folder }: { folder: string }): JSX.Element {
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="insp-row">
      <button
        type="button"
        className="ch-link"
        onClick={() => {
          setError(null);
          openTerminal(folder).catch((cause: unknown) => setError(reasonOf(cause)));
        }}
      >
        {t('Open in Terminal')}
      </button>
      {error && <span role="alert">{t('Could not open it: {error}', { error })}</span>}
    </div>
  );
}

// ─── path helpers ─────────────────────────────────────────────────────

function basename(p: string): string {
  const parts = p.split('/').filter(Boolean);
  return parts[parts.length - 1] ?? p;
}

function dirname(p: string): string {
  const idx = p.lastIndexOf('/');
  if (idx <= 0) return '';
  return abbreviatePath(p.slice(0, idx));
}

/** Abbreviate a long path by replacing the $HOME prefix with "~". */
function abbreviatePath(p: string): string {
  const m = p.match(/^\/Users\/[^/]+/);
  if (m) return '~' + p.slice(m[0].length);
  return p;
}
