// DEV-ONLY. The branch behind the Changes panel in preview-app.tsx: one working
// tree whose commits, pushes and pull request do what the real ones do, as far
// as the panel can tell. It refuses what the server would refuse, too.

import type {
  ChangesCommitParams,
  ChangesGitHubResult,
  ChangesPullRequestParams,
  ChangesPushParams,
  ChangesStatusResult,
  ProtocolRequest,
  WorkspaceDiffFile,
  WorkspaceDiffResult,
} from '@deepcode/protocol';

const id = (digit: number) => String(digit).repeat(40);

const LOADER: WorkspaceDiffFile = {
  path: 'src/loader.ts',
  status: 'modified',
  additions: 1,
  deletions: 0,
  binary: false,
  truncated: false,
  hunks: [
    {
      oldStart: 40,
      oldLines: 1,
      newStart: 40,
      newLines: 2,
      lines: [
        { kind: 'context', text: 'const raw = read(path);', oldLine: 40, newLine: 40 },
        { kind: 'addition', text: 'if (!raw) return defaults;', newLine: 41 },
      ],
    },
  ],
};
const BOSS: WorkspaceDiffFile = {
  path: 'src/boss.ts',
  status: 'modified',
  additions: 2,
  deletions: 1,
  binary: false,
  truncated: false,
  hunks: [
    {
      oldStart: 12,
      oldLines: 2,
      newStart: 12,
      newLines: 3,
      lines: [
        { kind: 'context', text: 'export function spawnBoss() {', oldLine: 12, newLine: 12 },
        { kind: 'deletion', text: '  return new Boss(1);', oldLine: 13 },
        { kind: 'addition', text: '  const phase = readPhase();', newLine: 13 },
        { kind: 'addition', text: '  return new Boss(phase);', newLine: 14 },
      ],
    },
  ],
};
const PICTURE: WorkspaceDiffFile = {
  path: 'assets/boss.png',
  status: 'added',
  additions: 0,
  deletions: 0,
  binary: true,
  truncated: false,
  hunks: [],
};

const ORDER = [BOSS, LOADER, PICTURE].map(({ path }) => path);

export class PreviewChanges {
  /** Committed on the branch; the rest is not committed. */
  private committed = [LOADER];
  private uncommitted = [BOSS, PICTURE];
  private commits = [{ id: id(1), subject: 'Fall back to the defaults' }];
  private pushed: string | undefined;
  private pullRequest: ChangesGitHubResult['pullRequest'];
  private versions = new Map([BOSS, PICTURE].map(({ path }) => [path, 'v1']));

  /** `checks`: `failed` or `pending` for one that is not through. */
  constructor(private readonly checks: string) {}

  /** The agent changes a file, or adds a line above the one in question. */
  edit(path: string): void {
    this.versions.set(path, `v${Math.random()}`);
    this.uncommitted = this.uncommitted.map((file) =>
      file.path !== path
        ? file
        : {
            ...file,
            hunks: file.hunks.map((hunk) => ({
              ...hunk,
              lines: hunk.lines.map((line) =>
                line.newLine === undefined ? line : { ...line, newLine: line.newLine + 5 },
              ),
            })),
          },
    );
  }

  diff({ base, paths }: Record<string, unknown>): WorkspaceDiffResult {
    const all = base === 'start' ? [...this.committed, ...this.uncommitted] : this.uncommitted;
    const files = Array.isArray(paths) ? all.filter(({ path }) => paths.includes(path)) : all;
    return {
      repository: true,
      base: base === 'start' ? 'start' : 'HEAD',
      truncated: false,
      root: '/Users/oratis/Projects/DeepCode/test',
      files: [...files].sort((a, b) => ORDER.indexOf(a.path) - ORDER.indexOf(b.path)),
      uncommitted: this.uncommitted.map(({ path, status }) => ({
        path,
        status,
        version: this.versions.get(path),
      })),
    };
  }

  status(): ChangesStatusResult {
    const tip = this.pushed;
    const ahead = tip ? this.commits.findIndex((commit) => commit.id === tip) : 0;
    return {
      repository: true,
      branch: 'task/boss-phases',
      head: this.commits[0]!.id,
      start: { commit: id(0), ref: 'origin/main' },
      commits: this.commits,
      ahead: this.commits.length,
      remotes: [
        {
          name: 'origin',
          address: 'github.com:octo/game.git',
          host: 'github.com',
          repository: 'octo/game',
          ...(tip && { tip }),
          ahead,
          behind: 0,
          defaultBranch: 'main',
        },
      ],
      skippedHooks: ['pre-commit'],
      refused: {},
    };
  }

  answer({ method, params }: ProtocolRequest): unknown {
    const head = this.commits[0]!.id;
    if (method === 'changes/commit') {
      const { files, message, ...seen } = params as unknown as ChangesCommitParams;
      if (seen.head !== head) return new Error('The branch has moved since you looked.');
      const stale = files.find(({ path, version }) => this.versions.get(path) !== version);
      if (stale) return new Error(`${stale.path} has changed since you looked.`);
      const chosen = new Set(files.map(({ path }) => path));
      this.committed.push(...this.uncommitted.filter(({ path }) => chosen.has(path)));
      this.uncommitted = this.uncommitted.filter(({ path }) => !chosen.has(path));
      const commit = id(this.commits.length + 1);
      this.commits = [{ id: commit, subject: message.split('\n')[0]! }, ...this.commits];
      return { commit };
    }
    if (method === 'changes/push') {
      const { commit } = params as unknown as ChangesPushParams;
      if (commit !== head) return new Error('The branch has moved since you looked.');
      this.pushed = commit;
      return { commit };
    }
    if (method === 'changes/pull-request') {
      const { title, base, repository, draft } = params as unknown as ChangesPullRequestParams;
      const url = 'https://github.com/octo/game/pull/7';
      this.pullRequest = { number: 7, url, title, state: 'open', draft, repository, base };
      return { number: 7, url };
    }
    if (method === 'changes/check-log')
      return {
        text: 'boss.test.ts: expected phase 2, got 1\n```\n##[error]Process completed with exit code 1.',
        shortened: true,
      };
    return this.github();
  }

  private github(): ChangesGitHubResult {
    const repository = 'octo/game';
    const url = 'https://github.com/octo/game/actions/runs/1/job/2';
    return {
      ...(this.pullRequest && { pullRequest: this.pullRequest }),
      targets: [{ repository, defaultBranch: 'main' }],
      template: '## Summary\n',
      ...(this.pushed && { commit: this.pushed }),
      repository,
      checks:
        this.pushed && this.checks
          ? [
              { id: '2', name: 'test', state: this.checks as 'failed', url, log: true },
              { id: '1', name: 'lint', state: 'passed', log: true },
            ]
          : [],
    };
  }
}
