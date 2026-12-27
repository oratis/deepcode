// DEV-ONLY. `attempts/*` in preview-app.tsx. Each attempt changes the same file
// in its own way; the first one is done at once, the others when a test says so.

import type {
  Attempt,
  AttemptsKeepParams,
  AttemptsKeepResult,
  AttemptsReadResult,
  AttemptsStartParams,
  ThreadSnapshot,
  WorkspaceDiffFile,
  WorkspaceDiffResult,
  WorkspaceRecord,
} from '@deepcode/protocol';

import { previewWorkspace, type PreviewWorkspace } from './preview-parallel.js';

function changed(path: string, ...added: string[]): WorkspaceDiffFile {
  const lines: WorkspaceDiffFile['hunks'][number]['lines'] = [
    { kind: 'context', text: 'export function login(user: string) {', oldLine: 8, newLine: 8 },
    { kind: 'deletion', text: '  return open(user);', oldLine: 9 },
    ...added.map((text, index) => ({ kind: 'addition' as const, text, newLine: 9 + index })),
  ];
  return {
    ...{ path, status: 'modified', binary: false, truncated: false },
    ...{ additions: added.length, deletions: 1 },
    hunks: [{ oldStart: 8, oldLines: 2, newStart: 8, newLines: 1 + added.length, lines }],
  };
}

const WORK: Array<{ answer: string; files: WorkspaceDiffFile[] }> = [
  {
    answer: 'The login checks the name first. **No new dependency**, and the tests pass.',
    files: [changed('src/login.ts', '  if (!known(user)) throw new Error(user);', '  open(user);')],
  },
  {
    answer: 'I moved the check into a guard of its own, so other pages can use it.',
    files: [
      changed('src/guard.ts', '  return known(user) ? open(user) : refuse(user);'),
      changed('src/login.ts', '  return guard(user);'),
    ],
  },
  { answer: 'It retries three times.', files: [changed('src/login.ts', '  retry(3, open);')] },
  { answer: 'I found nothing to change.', files: [] },
];

export interface PreviewHost {
  workspaces: PreviewWorkspace[];
  threads(): Array<{ id: string; cwd: string }>;
  read(threadId: string): ThreadSnapshot;
  /** A session with a turn that has said so much. It goes on unless `over`. */
  begin(cwd: string, title: string, prompt: string, said: string, over: boolean): Promise<void>;
  stop(threadId: string): Promise<void>;
  waiting(threadId: string): boolean;
}

export class PreviewAttempts {
  private sets = 0;
  /** This attempt can't be put away next time, for this reason. */
  stuck: { number: number; reason: string } | null = null;

  constructor(private readonly host: PreviewHost) {}

  async start({ source, input, attempts }: AttemptsStartParams): Promise<{ set: string }> {
    const set = `set-${++this.sets}`;
    const task = input.text.split('\n')[0]!;
    for (const index of attempts.keys()) {
      const number = index + 1;
      const record = previewWorkspace(`${set}-${number}`, {
        ...{ source, name: `${task} (${number})`, port: 4200 + 10 * index },
        attempt: { set, number, of: attempts.length },
      });
      this.host.workspaces.push({ record, dirtyFiles: WORK[index]!.files.length, ahead: 0 });
      const { answer } = WORK[index]!;
      await this.host.begin(record.path, record.name, input.text, answer, index === 0);
    }
    this.models.set(
      set,
      attempts.map(({ model }) => model),
    );
    return { set };
  }
  private readonly models = new Map<string, Array<string | undefined>>();

  private members(set: string): WorkspaceRecord[] {
    return this.host.workspaces
      .map(({ record }) => record)
      .filter(({ attempt }) => attempt?.set === set);
  }

  private threadIn(cwd: string): ThreadSnapshot | undefined {
    const found = this.host.threads().find((thread) => thread.cwd === cwd);
    return found && this.host.read(found.id);
  }

  read(set: string): AttemptsReadResult {
    let task = '';
    const attempts = this.members(set).map((workspace): Attempt => {
      const { number } = workspace.attempt!;
      const thread = this.threadIn(workspace.path);
      const last = thread?.turns.at(-1);
      const gone = workspace.state === 'archived';
      const model = this.models.get(set)?.[number - 1];
      task = workspace.name.replace(/ \(\d\)$/, '');
      return {
        ...{ number, workspace, threadId: thread?.id, moreFiles: false },
        ...(model && { model }),
        state: gone
          ? 'put-away'
          : last?.status === 'in_progress'
            ? this.host.waiting(thread!.id)
              ? 'waiting-for-user'
              : 'working'
            : (last?.status ?? 'idle'),
        turns: (thread?.turns ?? []).map(({ items: _items, ...turn }) => ({
          ...turn,
          ...(turn.completedAt && {
            startedAt: new Date(Date.parse(turn.completedAt) - number * 95_000).toISOString(),
          }),
        })),
        answer: last?.status === 'completed' ? WORK[number - 1]!.answer : '',
        files: gone
          ? []
          : WORK[number - 1]!.files.map(({ path, status, additions, deletions }) => ({
              ...{ path, status, additions, deletions },
            })),
      };
    });
    return { set, task, attempts };
  }

  async keep({ set, workspaceId, others }: AttemptsKeepParams): Promise<AttemptsKeepResult> {
    const results: AttemptsKeepResult['others'] = [];
    for (const workspace of this.members(set)) {
      if (workspace.id === workspaceId || !others.includes(workspace.id)) continue;
      const { number } = workspace.attempt!;
      const result = { workspaceId: workspace.id, number, branch: workspace.branch };
      const thread = this.threadIn(workspace.path);
      if (thread?.turns.at(-1)?.status === 'in_progress') await this.host.stop(thread.id);
      if (this.stuck?.number === number) results.push({ ...result, error: this.stuck.reason });
      else {
        workspace.state = 'archived';
        results.push(result);
      }
    }
    this.stuck = null;
    return { others: results };
  }

  /** What an attempt changed, if the folder is one of theirs. */
  diff(cwd: string, paths?: string[]): WorkspaceDiffResult | undefined {
    const at = this.host.workspaces.find(({ record }) => record.path === cwd)?.record.attempt;
    if (!at) return undefined;
    const { files } = WORK[at.number - 1]!;
    return {
      ...{ repository: true, base: 'start', truncated: false },
      files: paths ? files.filter(({ path }) => paths.includes(path)) : files,
    };
  }
}
