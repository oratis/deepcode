// Right-column activity bar (48 px) — always present on the far right.
//
// Each icon opens its OWN distinct right-side panel (VS Code activity-bar
// model), so it's no longer "everything opens the inspector":
//   • ◔ Needs me  — what every session is waiting on; only when the server has it
//   • ◎ Goal      — what the session is to reach; only when the server has it
//   • ⏵ Jobs      — what runs in the background; only when the server has it
//   • ⓘ Inspector — plan / context / recent files / session (toggles the panel)
//   • ▤ Files     — the file preview panel (Source / Diff / History)
//   • ⑂ Changes   — review findings + the working-tree diff (apply / revert)
//   • ⚙ Settings  — the Settings shell (a main-area screen, not a right panel)
// The active panel's icon is highlighted; clicking it again closes the panel.

import { t } from '../lib/i18n.js';
import type { JSX } from 'react';

interface InspectorRailProps {
  /** Absent when the app-server does not serve the needs-me queue. */
  attention?: {
    active: boolean;
    /** Requests an agent is stopped on. */
    waiting: number;
    onToggle: () => void;
  };
  /** Absent when the app-server does not serve goals. */
  goal?: {
    active: boolean;
    /** Runs, or waits for the user. */
    state: 'running' | 'waiting' | null;
    onToggle: () => void;
  };
  /** Absent when the app-server does not serve jobs. */
  jobs?: {
    active: boolean;
    /** In any session. */
    running: number;
    onToggle: () => void;
  };
  /** Inspector panel is the visible right panel. */
  inspectorActive: boolean;
  /** File preview panel is the visible right panel. */
  filesActive: boolean;
  /** Changes panel is the visible right panel. */
  changesActive: boolean;
  /** On any settings-family screen (highlights the cog). */
  settingsActive: boolean;
  /** Plan items pending — badge on the Inspector icon. */
  planCount?: number;
  /** Context fill 0..1 — tints the Inspector icon (warn ≥ 0.8). */
  contextFill?: number;
  /** Findings awaiting action, else changed files — badge on the Changes icon. */
  changesCount?: number;
  onToggleInspector: () => void;
  onToggleFiles: () => void;
  onToggleChanges: () => void;
  onSettings: () => void;
}

export function InspectorRail({
  attention,
  goal,
  jobs,
  inspectorActive,
  filesActive,
  changesActive,
  settingsActive,
  planCount,
  contextFill,
  changesCount,
  onToggleInspector,
  onToggleFiles,
  onToggleChanges,
  onSettings,
}: InspectorRailProps): JSX.Element {
  const ctxColor =
    contextFill === undefined
      ? undefined
      : contextFill > 0.8
        ? 'var(--warn)'
        : contextFill > 0.6
          ? 'var(--text-0)'
          : undefined;

  const ctxTitle =
    contextFill === undefined
      ? ''
      : t(' · context {percent}%', { percent: Math.round(contextFill * 100) });

  return (
    <aside className="inspector-rail" aria-label={t('Workspace panels')}>
      {attention && (
        <button
          type="button"
          className={'rail-btn' + (attention.active ? ' active' : '')}
          aria-pressed={attention.active}
          aria-label={t('Needs me, {waiting} waiting', { waiting: attention.waiting })}
          title={t('Needs me — approvals, questions and results across sessions')}
          onClick={attention.onToggle}
        >
          <IconAttention />
          <span className="rail-label">{t('Needs me')}</span>
          {attention.waiting > 0 && (
            <span className="dot-badge waiting">
              {attention.waiting > 99 ? '99+' : attention.waiting}
            </span>
          )}
        </button>
      )}
      {goal && (
        <button
          type="button"
          className={'rail-btn' + (goal.active ? ' active' : '')}
          aria-pressed={goal.active}
          title={
            t('Goal — what this session is to reach') +
            (goal.state === 'running'
              ? t(' · running')
              : goal.state === 'waiting'
                ? t(' · needs you')
                : '')
          }
          onClick={goal.onToggle}
        >
          <IconGoal />
          <span className="rail-label">{t('Goal')}</span>
          {goal.state && (
            <span className={'dot-badge' + (goal.state === 'waiting' ? ' waiting' : '')}>
              {goal.state === 'waiting' ? '!' : '•'}
            </span>
          )}
        </button>
      )}
      {jobs && (
        <button
          type="button"
          className={'rail-btn' + (jobs.active ? ' active' : '')}
          aria-pressed={jobs.active}
          aria-label={t('Jobs, {running} running', { running: jobs.running })}
          title={t('Jobs — shells, commands and sub-agents in the background')}
          onClick={jobs.onToggle}
        >
          <IconJobs />
          <span className="rail-label">{t('Jobs')}</span>
          {jobs.running > 0 && (
            <span className="dot-badge">{jobs.running > 99 ? '99+' : jobs.running}</span>
          )}
        </button>
      )}

      <button
        type="button"
        className={'rail-btn' + (inspectorActive ? ' active' : '')}
        aria-pressed={inspectorActive}
        title={
          t('Inspector') +
          (planCount ? t(' · {count} pending', { count: planCount }) : '') +
          ctxTitle
        }
        style={ctxColor && !inspectorActive ? { color: ctxColor } : undefined}
        onClick={onToggleInspector}
      >
        <IconInspector />
        <span className="rail-label">{t('Inspector')}</span>
        {planCount !== undefined && planCount > 0 && <span className="dot-badge">{planCount}</span>}
      </button>

      <button
        type="button"
        className={'rail-btn' + (filesActive ? ' active' : '')}
        aria-pressed={filesActive}
        title={t('Files — preview, diff & history')}
        onClick={onToggleFiles}
      >
        <IconFiles />
        <span className="rail-label">{t('Files')}</span>
      </button>

      <button
        type="button"
        className={'rail-btn' + (changesActive ? ' active' : '')}
        aria-pressed={changesActive}
        title={t('Changes — review findings & the working-tree diff')}
        onClick={onToggleChanges}
      >
        <IconChanges />
        <span className="rail-label">{t('Changes')}</span>
        {changesCount !== undefined && changesCount > 0 && (
          <span className="dot-badge">{changesCount}</span>
        )}
      </button>

      <span className="rail-spacer" />
      <button
        type="button"
        className={'rail-btn' + (settingsActive ? ' active' : '')}
        aria-pressed={settingsActive}
        title={t('Settings')}
        onClick={onSettings}
      >
        <IconSettings />
        <span className="rail-label">{t('Settings')}</span>
      </button>
    </aside>
  );
}

/** Needs me — a tray with something in it. */
function IconAttention(): JSX.Element {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M2.2 9.4 4 3.4h8l1.8 6v3.2a.7.7 0 0 1-.7.7H2.9a.7.7 0 0 1-.7-.7Z" />
      <path d="M2.4 9.4h3.1c.3 1.2 1.2 1.9 2.5 1.9s2.2-.7 2.5-1.9h3.1" />
    </svg>
  );
}

/** Goal — a target. */
function IconGoal(): JSX.Element {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      aria-hidden="true"
    >
      <circle cx="8" cy="8" r="6" />
      <circle cx="8" cy="8" r="2.6" />
      <circle cx="8" cy="8" r="0.6" fill="currentColor" stroke="none" />
    </svg>
  );
}

/** Jobs — a prompt in a window. */
function IconJobs(): JSX.Element {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="2" y="3" width="12" height="10" rx="1.4" />
      <path d="M4.8 6.2 6.8 8l-2 1.8M8.4 10h2.8" />
    </svg>
  );
}

/** Inspector — info/details glyph. */
function IconInspector(): JSX.Element {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <circle cx="8" cy="8" r="6" />
      <path d="M8 7.4v3.2" />
      <circle cx="8" cy="5.1" r="0.65" fill="currentColor" stroke="none" />
    </svg>
  );
}

/** Files — document with a folded corner + text lines. */
function IconFiles(): JSX.Element {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M4 2.6h4.4L12 6.1v7.1a.7.7 0 0 1-.7.7H4a.7.7 0 0 1-.7-.7V3.3A.7.7 0 0 1 4 2.6Z" />
      <path d="M8.3 2.7V6.1H12" />
      <path d="M5.6 9.1h4.8M5.6 11.2h3" />
    </svg>
  );
}

/** Changes — a branch/diff glyph. */
function IconChanges(): JSX.Element {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="4.5" cy="4" r="1.6" />
      <circle cx="4.5" cy="12" r="1.6" />
      <circle cx="11.5" cy="7" r="1.6" />
      <path d="M4.5 5.6v4.8" />
      <path d="M10 7.6c-2.4.6-4 1.4-4.2 2.7" />
    </svg>
  );
}

/** Settings — gear. */
function IconSettings(): JSX.Element {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="8" cy="8" r="2.1" />
      <path d="M8 1.6v1.9M8 12.5v1.9M3.5 3.5l1.35 1.35M11.15 11.15l1.35 1.35M1.6 8h1.9M12.5 8h1.9M3.5 12.5l1.35-1.35M11.15 4.85l1.35-1.35" />
    </svg>
  );
}
