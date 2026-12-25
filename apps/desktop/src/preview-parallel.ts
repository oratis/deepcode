// DEV-ONLY data for the parallel-sessions preview: three workspaces, and one
// session for each thing the needs-me queue can say. Used by preview-app.tsx
// with `?scenario=parallel`; the preview's server does the rest.

import type { TurnStatus, WorkspaceRecord } from '@deepcode/protocol';

const REPO = '/Users/oratis/Projects/DeepCode/test';
const WORKTREES = '/Users/oratis/.deepcode/worktrees';
const ago = (minutes: number): string => new Date(Date.now() - minutes * 60_000).toISOString();

export interface PreviewWorkspace {
  record: WorkspaceRecord;
  dirtyFiles: number;
  ahead: number;
}

export function previewWorkspace(
  name: string,
  over: Partial<WorkspaceRecord> = {},
): WorkspaceRecord {
  return {
    id: `ws-${name}`,
    name,
    source: REPO,
    path: `${WORKTREES}/${name}`,
    branch: `task/${name}`,
    baseRef: 'origin/main',
    baseCommit: 'e4be75f0c1d2',
    state: 'ready',
    setup: 'succeeded',
    port: 4100,
    createdAt: ago(200),
    updatedAt: ago(5),
    ...over,
  };
}

export const PREVIEW_WORKSPACES: PreviewWorkspace[] = [
  { record: previewWorkspace('boss-phase'), dirtyFiles: 3, ahead: 2 },
  {
    record: previewWorkspace('touch-controls', { setup: 'awaiting-trust', port: 4110 }),
    dirtyFiles: 0,
    ahead: 0,
  },
  {
    record: previewWorkspace('sound-effects-and-music', {
      state: 'setup-failed',
      setup: 'failed',
      port: 4120,
      error: 'pnpm install exited with code 1.',
    }),
    dirtyFiles: 0,
    ahead: 1,
  },
];

export interface PreviewSession {
  id: string;
  title: string;
  cwd: string;
  since: string;
  status: TurnStatus;
  /** What the agent had said when the preview starts. */
  said: string;
  waiting?:
    | { kind: 'approval'; toolName: string; reason: string; rule?: string }
    | {
        kind: 'question';
        question: string;
        options: Array<{ label: string; description: string }>;
        multiSelect?: boolean;
      };
}

const [boss, touch, sound] = PREVIEW_WORKSPACES.map(({ record }) => record.path);

export const PREVIEW_SESSIONS: PreviewSession[] = [
  {
    id: 'parallel-approval',
    title: 'Add a second phase to the boss',
    cwd: boss!,
    since: ago(6),
    status: 'in_progress',
    said: 'The second phase is in place. I want to run the tests before I go on.',
    waiting: {
      kind: 'approval',
      toolName: 'Bash',
      reason: 'requires approval: pnpm test --filter game',
      rule: 'Bash(=pnpm test --filter game)',
    },
  },
  {
    id: 'parallel-question',
    title: 'Make it playable on a phone',
    cwd: touch!,
    since: ago(14),
    status: 'in_progress',
    said: 'There are two ways to steer with a finger.',
    waiting: {
      kind: 'question',
      question: 'How should the ship follow a finger?',
      options: [
        { label: 'Drag anywhere', description: 'The ship moves by the same distance' },
        { label: 'Jump to touch', description: 'The ship goes where the finger is' },
      ],
    },
  },
  {
    id: 'parallel-running',
    title: 'Add sound to every weapon',
    cwd: sound!,
    since: ago(2),
    status: 'in_progress',
    said: 'Listing the weapons first.',
  },
  {
    id: 'parallel-failed',
    title: 'Loop the background music',
    cwd: sound!,
    since: ago(21),
    status: 'failed',
    said: 'Looking for the audio loader.',
  },
  {
    id: 'parallel-finished',
    title: 'Explain how scoring works',
    cwd: REPO,
    since: ago(33),
    status: 'completed',
    said: 'Score is kept in `score` and drawn on every frame.',
  },
];

/** What the running session says next, a few words at a time. */
export const RUNNING_WORDS =
  'The laser, the missile and the shield each need a sound. I will load them once, keep them in memory, and play a copy on every shot so quick fire does not cut itself off.'.split(
    ' ',
  );
