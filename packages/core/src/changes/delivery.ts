// Commit, push and what the user has to know before either. The user asks for
// each of them; no tool of the agent leads here.
// Decision: docs/adr/0007-review-and-delivery.md
//
// Every request names what the user saw: the branch, the commit it was on, the
// files as they were, the address. If any of that has changed, it is refused
// instead of doing something nobody confirmed.

import { access, constants, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

import { enterWorkspace } from '../workspaces/presence.js';
import { WorkspaceError } from '../workspaces/types.js';
import { exists, UNFINISHED } from '../workspaces/unsaved.js';
import {
  configured,
  defaultBranchOf,
  openCheckout,
  remoteNames,
  startingPoint,
  uncommittedFiles,
  versionOf,
  type Checkout,
  type ConfigEntry,
  type StartingPoint,
} from './checkout.js';
import {
  checkLog,
  createPullRequest,
  gitHubState,
  type GitHubState,
  type PullRequestDraft,
} from './github.js';
import { describeRemote, withoutCredentials } from './remote.js';

export interface ChangesRemote {
  name: string;
  /** Where a push goes, without credentials. Absent if DeepCode can't push there. */
  address?: string;
  host?: string;
  /** `owner/name`. */
  repository?: string;
  /** This branch there, as last seen. Absent if it was never pushed or fetched. */
  tip?: string;
  /** Commits here that are not there, and the other way round. */
  ahead: number;
  behind: number;
  /** The default branch there, as last seen. */
  defaultBranch?: string;
}

export interface ChangesStatus {
  repository: boolean;
  /** Absent while no branch is checked out. */
  branch?: string;
  /** Absent before the first commit. */
  head?: string;
  start?: StartingPoint;
  /** Commits since `start`, newest first; `ahead` counts all of them. */
  commits: Array<{ id: string; subject: string }>;
  ahead: number;
  /** The first one is where the branch belongs. */
  remotes: ChangesRemote[];
  /** Hooks of this repository that DeepCode does not run. */
  skippedHooks: string[];
  /** Why DeepCode won't do it here. */
  refused: { commit?: string; push?: string };
}

export interface CommitRequest {
  branch: string;
  /** The commit it goes on top of; '' for the first one. */
  head: string;
  message: string;
  files: Array<{ path: string; version: string }>;
}

export interface PushRequest {
  branch: string;
  commit: string;
  remote: string;
  address: string;
}

const COMMITS_LISTED = 50;
const REMOTES_LISTED = 10;
const HOOKS = ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'pre-push'];
const COMMIT_LIMIT = 5 * 60_000;
const PUSH_LIMIT = 15 * 60_000;

export class ChangeManager {
  private readonly controller = new AbortController();
  /** One operation at a time in each checkout. */
  private readonly tails = new Map<string, Promise<unknown>>();

  /** `directory` is the DeepCode data directory. */
  constructor(private readonly directory: string) {}

  async status(cwd: string): Promise<ChangesStatus> {
    const checkout = await openCheckout(this.directory, cwd, this.controller.signal);
    return checkout ? statusOf(checkout) : NO_REPOSITORY;
  }

  /** Commit these files, and nothing else that may be staged. */
  commit(cwd: string, request: CommitRequest): Promise<{ commit: string; warning?: string }> {
    return this.operate(cwd, COMMIT_LIMIT, async (checkout, signal) => {
      const { root, run } = checkout;
      const status = await statusOf(checkout);
      if (status.refused.commit) throw new WorkspaceError(status.refused.commit);
      expectSame(status, request.branch, request.head);
      const message = request.message.replace(/\r\n?/g, '\n').trim();
      if (!message || message.includes('\0')) throw new WorkspaceError('Write a commit message.');
      if (!request.files.length) throw new WorkspaceError('Choose at least one file.');

      const listed = new Map((await uncommittedFiles(checkout)).map((file) => [file.path, file]));
      const paths = new Set<string>();
      for (const { path, version } of request.files) {
        const file = listed.get(path);
        if (!file?.version || file.version !== version) throw changed(path);
        if (file.status === 'conflicted')
          throw new WorkspaceError(`${path} has a conflict. Resolve it, then try again.`);
        paths.add(path);
        const { previousPath } = file;
        if (previousPath && (await versionOf(join(root, previousPath))) === 'gone')
          paths.add(previousPath);
      }
      const input = [...paths].join('\0');
      const from = ['--pathspec-from-file=-', '--pathspec-file-nul'];

      // An index of its own: what else is staged stays staged and stays out. Not in
      // the system's temporary folder, where sandboxed commands can write.
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      const temporary = await mkdtemp(join(this.directory, 'commit-'));
      try {
        const env = { GIT_INDEX_FILE: join(temporary, 'index') };
        await run(['read-tree', ...(status.head ? [status.head] : ['--empty'])], { env, signal });
        // -f: only files Git listed as changes get here, and one of those can be
        // ignored and yet staged.
        const add = ['--literal-pathspecs', 'add', '--all', '--force', ...from];
        await run(add, { env, input, signal });
        // After reading them, not before: this way nothing can slip in between.
        for (const { path, version } of request.files)
          if ((await versionOf(join(root, path))) !== version) throw changed(path);
        // On top of another commit, this index would undo what that one changed.
        expectSame(await placeOf(checkout), request.branch, request.head);
        await run(['commit', '--quiet', '--no-verify', '--cleanup=whitespace', '--file=-'], {
          env,
          input: message,
          signal,
        });
      } finally {
        await rm(temporary, { recursive: true, force: true });
      }
      const commit = (await run(['rev-parse', 'HEAD'])).trim();
      try {
        await run(['--literal-pathspecs', 'reset', '--quiet', ...from], { input });
        return { commit };
      } catch (error) {
        return {
          commit,
          warning: `The commit was made, but Git's index still lists these files as changed: ${reason(error)}. Run \`git reset\` to correct that.`,
        };
      }
    });
  }

  /** Push the confirmed commit to the branch of the same name. Never forces. */
  push(cwd: string, request: PushRequest): Promise<{ commit: string }> {
    return this.operate(cwd, PUSH_LIMIT, async (checkout, signal) => {
      const status = await statusOf(checkout);
      if (status.refused.push) throw new WorkspaceError(status.refused.push);
      expectSame(status, request.branch, request.commit);
      const { name } = expectRemote(status, request.remote, request.address);
      const { branch, commit } = request;
      await refuseLargeFiles(checkout);
      try {
        await checkout.run(
          [
            ...['push', '--no-verify', '--no-follow-tags'],
            // Would push a submodule, with the submodule's own configuration.
            '--recurse-submodules=no',
            ...['--', name, `${commit}:refs/heads/${branch}`],
          ],
          // What `describeRemote` lets through, and only for this call.
          { signal, env: { GIT_ALLOW_PROTOCOL: 'https:http:ssh' } },
        );
      } catch (error) {
        const said = reason(error);
        throw new WorkspaceError(
          /non-fast-forward|fetch first/.test(said)
            ? `${name} has commits on ${branch} that are not here, and DeepCode never forces a push. Fetch and merge them first, or ask the agent to.`
            : said,
          { cause: error },
        );
      }
      // So that a plain `git pull` or `git push` knows the branch. Not worth failing for.
      if (!configured(checkout.config, `branch.${branch}.merge`))
        await checkout.ask([
          ...['branch', `--set-upstream-to=refs/remotes/${name}/${branch}`],
          ...['--', branch],
        ]);
      return { commit };
    });
  }

  /** The pull request and the checks of a branch. Asks GitHub, through gh. */
  async github(cwd: string, remote: string): Promise<GitHubState> {
    const checkout = await this.open(cwd);
    const status = await statusOf(checkout);
    return gitHubState(this.at(checkout), expectGitHub(status, remote), status.branch);
  }

  openPullRequest(
    cwd: string,
    request: Omit<PushRequest, 'address'> & PullRequestDraft,
  ): Promise<{ number: number; url: string }> {
    return this.operate(cwd, COMMIT_LIMIT, async (checkout) => {
      const status = await statusOf(checkout);
      expectSame(status, request.branch, request.commit);
      const remote = expectGitHub(status, request.remote);
      if (remote.tip !== request.commit)
        throw new WorkspaceError(`Push ${request.branch} first: GitHub has other commits on it.`);
      return createPullRequest(this.at(checkout), remote, request.branch, request);
    });
  }

  async checkLog(
    cwd: string,
    request: { remote: string; repository: string; checkId: string },
  ): Promise<{ text: string; shortened: boolean }> {
    const checkout = await this.open(cwd);
    const remote = expectGitHub(await statusOf(checkout), request.remote);
    return checkLog(this.at(checkout), remote, request.repository, request.checkId);
  }

  /** Stop everything, and wait until it has stopped. */
  async close(): Promise<void> {
    this.controller.abort();
    await Promise.allSettled(this.tails.values());
  }

  private at(checkout: Checkout) {
    return { checkout, signal: this.controller.signal };
  }

  private async open(cwd: string, signal = this.controller.signal): Promise<Checkout> {
    const checkout = await openCheckout(this.directory, cwd, signal);
    if (!checkout) throw new WorkspaceError(`${cwd} is not in a Git repository.`);
    return checkout;
  }

  private async operate<T>(
    cwd: string,
    limit: number,
    work: (checkout: Checkout, signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const { root } = await this.open(cwd);
    const before = this.tails.get(root);
    const task = (async () => {
      await before?.catch(() => undefined);
      const signal = AbortSignal.any([this.controller.signal, AbortSignal.timeout(limit)]);
      // Its folder must not be archived meanwhile.
      const leave = await enterWorkspace(this.directory, root);
      try {
        return await work(await this.open(cwd, signal), signal);
      } catch (error) {
        if (!signal.aborted || this.controller.signal.aborted) throw error;
        throw new WorkspaceError(`Stopped after ${limit / 60_000} minutes without an end.`);
      } finally {
        await leave?.().catch(() => undefined);
      }
    })();
    this.tails.set(root, task);
    try {
      return await task;
    } finally {
      if (this.tails.get(root) === task) this.tails.delete(root);
    }
  }
}

const NO_REPOSITORY: ChangesStatus = {
  repository: false,
  commits: [],
  ahead: 0,
  remotes: [],
  skippedHooks: [],
  refused: {},
};

/** The branch that is checked out, and its last commit. '' for what there isn't. */
async function placeOf({ ask }: Checkout): Promise<{ branch: string; head: string }> {
  const [head, symbolic] = await Promise.all([
    ask(['rev-parse', '--verify', '--quiet', 'HEAD']),
    ask(['symbolic-ref', '--quiet', 'HEAD']),
  ]);
  const prefix = 'refs/heads/';
  return { head, branch: symbolic.startsWith(prefix) ? symbolic.slice(prefix.length) : '' };
}

async function statusOf(checkout: Checkout): Promise<ChangesStatus> {
  const { ask, config } = checkout;
  const [{ branch, head }, start, dir] = await Promise.all([
    placeOf(checkout),
    startingPoint(checkout),
    ask(['rev-parse', '--absolute-git-dir']),
  ]);
  const range = start ? `${start.commit}..HEAD` : 'HEAD';
  const log = ['log', '--no-show-signature', '-z', '--format=%H%x09%s', `-${COMMITS_LISTED}`];
  const [listed, count, remotes, skippedHooks, unfinished] = await Promise.all([
    head && start ? ask([...log, range, '--']) : '',
    head && start ? ask(['rev-list', '--count', range, '--']) : '0',
    Promise.all(
      remoteNames(config, branch)
        .slice(0, REMOTES_LISTED)
        .map((name) => remoteStatus(checkout, name, branch)),
    ),
    hooksOf(checkout),
    unfinishedIn(dir),
  ]);
  const everywhere = unfinished
    ? `A ${unfinished} is unfinished here. Finish or abort it, then try again.`
    : branch
      ? undefined
      : 'No branch is checked out here. Create one first, so that the commits belong to something.';
  return {
    repository: true,
    ...(branch && { branch }),
    ...(head && { head }),
    ...(start && { start }),
    commits: listed.split('\0').flatMap((line) => {
      const [id, ...subject] = line.trim().split('\t');
      return id ? [{ id, subject: subject.join('\t').slice(0, 200) }] : [];
    }),
    ahead: Number(count),
    remotes,
    skippedHooks,
    refused: {
      commit: everywhere ?? programProblem(config, 'commit') ?? filterProblem(checkout.filters),
      push: everywhere ?? programProblem(config, 'push'),
    },
  };
}

async function remoteStatus(
  checkout: Checkout,
  name: string,
  branch: string,
): Promise<ChangesRemote> {
  const { ask } = checkout;
  const tipOf = `refs/remotes/${name}/${branch}`;
  const [addresses, tip, defaultBranch] = await Promise.all([
    ask(['remote', 'get-url', '--push', '--all', '--', name]),
    branch ? ask(['rev-parse', '--verify', '--quiet', tipOf]) : '',
    defaultBranchOf(checkout, name),
  ]);
  const counts = tip
    ? await ask(['rev-list', '--left-right', '--count', `${tipOf}...HEAD`, '--'])
    : '';
  const [behind = 0, ahead = 0] = counts.split('\t').map(Number);
  // With several, one push goes to all of them.
  const described = addresses.includes('\n') ? undefined : describeRemote(addresses);
  return {
    name,
    ...described,
    ...(tip && { tip }),
    ahead,
    behind,
    ...(defaultBranch && { defaultBranch: defaultBranch.slice(name.length + 1) }),
  };
}

/** Hooks check commits in many teams, so say which ones are not run. */
async function hooksOf({ root, config, ask }: Checkout): Promise<string[]> {
  const path = configured(config, 'core.hookspath');
  const common = await ask(['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const folder = path ? resolve(root, path.replace(/^~(?=\/)/, homedir())) : join(common, 'hooks');
  // Husky puts a stub for every hook in `_`; the real ones are next to it.
  const real = basename(folder) === '_' ? dirname(folder) : folder;
  const found = await Promise.all(
    HOOKS.map((name) =>
      access(join(real, name), real === folder ? constants.X_OK : constants.F_OK).then(
        () => [name],
        () => [],
      ),
    ),
  );
  return found.flat();
}

async function unfinishedIn(dir: string): Promise<string | undefined> {
  if (!dir) return undefined;
  for (const [name, what] of UNFINISHED) if (await exists(join(dir, name))) return what;
  return undefined;
}

// What makes Git run a program, or send credentials somewhere else, when it signs
// and stores a commit or pushes. Hooks and core.fsmonitor are always off. A push
// can be signed, too.
const SIGNING = /^gpg\.(?:(?:.+\.)?program|ssh\.defaultkeycommand)$/s;
const PROGRAMS = {
  commit: [SIGNING, /^lfs\.extension\..+$/s],
  push: [
    SIGNING,
    /^(?:core\.(?:sshcommand|askpass|gitproxy|alternaterefscommand)|credential\.(?:.+\.)?helper|remote\..+\.(?:receivepack|vcs|proxy|proxyauthmethod)|http\..+)$/s,
  ],
};
/** Settings of the transfer itself, common in repositories with large files. */
const HARMLESS = /^http\.(?:postbuffer|version|lowspeedlimit|lowspeedtime)$/;

function programProblem(config: ConfigEntry[], operation: 'commit' | 'push'): string | undefined {
  const found = config.find(
    ({ key, own }) =>
      own && PROGRAMS[operation].some((program) => program.test(key)) && !HARMLESS.test(key),
  );
  return found && refusal(found.key);
}

function filterProblem([name]: string[]): string | undefined {
  return name === undefined ? undefined : refusal(`filter.${name}`);
}

function refusal(key: string): string {
  return `This repository's own Git configuration sets ${key.slice(0, 100)}, which can run a program or redirect what is sent. DeepCode doesn't use such settings from a repository. Do this step in a terminal, or move the setting to your own ~/.gitconfig.`;
}

/** Their contents are uploaded by a hook, and hooks are off. */
async function refuseLargeFiles({ ask }: Checkout): Promise<void> {
  const rule = 'filter=lfs';
  const paths = [':(top,glob)**/.gitattributes'];
  if (
    await ask([
      'grep',
      '--files-with-matches',
      '--fixed-strings',
      '-e',
      rule,
      'HEAD',
      '--',
      ...paths,
    ])
  )
    throw new WorkspaceError(
      "This repository uses Git LFS, and DeepCode doesn't upload its files. Push in a terminal.",
    );
}

function expectSame(
  status: { branch?: string; head?: string },
  branch: string,
  head: string,
): void {
  if (status.branch !== branch || (status.head ?? '') !== head)
    throw new WorkspaceError(
      'The branch has moved since you looked. Check the changes again, then confirm.',
    );
}

function expectRemote(status: ChangesStatus, name: string, address?: string): ChangesRemote {
  const remote = status.remotes.find((candidate) => candidate.name === name);
  if (!remote) throw new WorkspaceError(`There is no remote named "${name.slice(0, 80)}".`);
  if (!remote.address)
    throw new WorkspaceError(
      `DeepCode can't push to ${name}: it needs one https or ssh address. Push in a terminal.`,
    );
  if (address !== undefined && remote.address !== address)
    throw new WorkspaceError(`The address of ${name} has changed. Check it, then confirm again.`);
  return remote;
}

function expectGitHub(status: ChangesStatus, name: string) {
  const { host, repository, tip, address } = expectRemote(status, name);
  if (!host || !repository)
    throw new WorkspaceError(`${address} is not the address of a repository on GitHub.`);
  return { host, repository, tip };
}

function changed(path: string): WorkspaceError {
  return new WorkspaceError(
    `${path} has changed since you looked. Check the changes again, then confirm.`,
  );
}

function reason(error: unknown): string {
  return withoutCredentials((error as Error).message);
}
