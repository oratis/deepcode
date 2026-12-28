// Pull requests and checks, through the GitHub CLI: it already holds the user's
// sign-in, so DeepCode never sees a token. Only `gh api` is used. It needs no
// repository around it, and what it sends goes in as JSON, not as arguments.

import { spawn } from 'node:child_process';
import { access, constants } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join, relative } from 'node:path';
import process from 'node:process';

import { gitSpawnEnv } from '../util/git-env.js';
import { WorkspaceError } from '../workspaces/types.js';
import type { Checkout } from './checkout.js';
import { withoutCredentials } from './remote.js';

export interface PullRequest {
  number: number;
  url: string;
  title: string;
  state: 'open' | 'closed' | 'merged';
  draft: boolean;
  /** The repository and the branch it asks to be merged into. */
  repository: string;
  base: string;
}

export interface GitHubCheck {
  id: string;
  name: string;
  state: 'pending' | 'passed' | 'failed' | 'skipped';
  url?: string;
  /** What it says about itself, in a line. */
  summary?: string;
  /** Whether there is an output to read. */
  log: boolean;
}

export interface GitHubState {
  /** The open one, else the one changed last. */
  pullRequest?: PullRequest;
  /** Where a pull request can go. A fork's original comes first. */
  targets: Array<{ repository: string; defaultBranch: string }>;
  /** The repository's own text for a new pull request. */
  template?: string;
  /** The commit the checks ran on, and the repository they belong to. */
  commit?: string;
  repository: string;
  checks: GitHubCheck[];
}

export interface PullRequestDraft {
  /** One of `targets`. */
  repository: string;
  base: string;
  title: string;
  body: string;
  draft: boolean;
}

interface Remote {
  host: string;
  repository: string;
  tip?: string;
}
interface Place {
  checkout: Checkout;
  signal: AbortSignal;
}

const REPOSITORY = /^[\w.-]+\/[\w.-]+$/;
const TIME_LIMIT = 25_000;
const OUTPUT_LIMIT = 8 * 1024 * 1024;
const TEMPLATE_LIMIT = 20_000;
const LOG_LIMIT = 16_000;

export async function gitHubState(
  place: Place,
  remote: Remote,
  branch: string | undefined,
): Promise<GitHubState> {
  const targets = await targetsOf(place, remote);
  const [owner] = remote.repository.split('/');
  const found = branch
    ? await Promise.all(
        targets.map(({ repository }) =>
          pullRequests(place, remote.host, repository, owner!, branch),
        ),
      )
    : [];
  const all = found.flat();
  const latest = all.find(({ state }) => state === 'open') ?? all[0];
  const repository = latest?.repository ?? remote.repository;
  // What the user pushed last, unless others have pushed to the pull request.
  const commit = latest?.state === 'open' ? latest.commit : remote.tip;
  const [checks, template] = await Promise.all([
    commit ? checksOf(place, remote.host, repository, commit) : [],
    templateOf(place.checkout),
  ]);
  return {
    ...(latest && { pullRequest: withoutCommit(latest) }),
    targets,
    ...(template && { template }),
    ...(commit && { commit }),
    repository,
    checks,
  };
}

export async function createPullRequest(
  place: Place,
  remote: Remote,
  branch: string,
  draft: PullRequestDraft,
): Promise<{ number: number; url: string }> {
  const title = draft.title.trim();
  if (!title || /[\r\n\0]/.test(title) || title.length > 256)
    throw new WorkspaceError('The title of a pull request is one line of up to 256 characters.');
  if (draft.body.length > 65_000)
    throw new WorkspaceError('The description is too long for GitHub (65,000 characters).');
  await place.checkout.run(['check-ref-format', `refs/heads/${draft.base}`]).catch(() => {
    throw new WorkspaceError(`"${draft.base.slice(0, 80)}" is not the name of a branch.`);
  });
  const targets = await targetsOf(place, remote);
  if (!targets.some(({ repository }) => repository === draft.repository))
    throw new WorkspaceError(`${remote.repository} can't open a pull request there.`);
  const own = draft.repository === remote.repository;
  if (own && draft.base === branch)
    throw new WorkspaceError(`${branch} can't be merged into itself.`);
  const created = await api<{ number?: unknown; html_url?: unknown }>(
    place,
    remote.host,
    `repos/${draft.repository}/pulls`,
    {
      title,
      body: draft.body,
      base: draft.base,
      draft: draft.draft,
      head: own ? branch : `${remote.repository.split('/')[0]}:${branch}`,
      ...(!own && { head_repo: remote.repository.split('/')[1] }),
    },
  );
  const url = link(created.html_url, remote.host);
  if (typeof created.number !== 'number' || !url)
    throw new WorkspaceError('GitHub gave an answer DeepCode does not understand.');
  return { number: created.number, url };
}

/** The part of a check's output that says why it failed. */
export async function checkLog(
  place: Place,
  remote: Remote,
  repository: string,
  checkId: string,
): Promise<{ text: string; shortened: boolean }> {
  if (!/^\d{1,20}$/.test(checkId)) throw new WorkspaceError('This check has no output to read.');
  const targets = await targetsOf(place, remote);
  if (!targets.some((target) => target.repository === repository))
    throw new WorkspaceError(`${repository.slice(0, 100)} is not where these checks ran.`);
  const run = await api<CheckRun>(place, remote.host, `repos/${repository}/check-runs/${checkId}`);
  if (run.app?.slug === 'github-actions') {
    // For GitHub Actions the check is the job.
    const log = await jobLog(
      place,
      remote.host,
      `repos/${repository}/actions/jobs/${checkId}/logs`,
    );
    if (log.trim()) return excerpt(log);
  }
  const { title, summary, text } = run.output ?? {};
  return excerpt([title, summary, text].filter((part) => typeof part === 'string').join('\n\n'));
}

/** '' if there is none: logs expire, and a job that never started has none. */
async function jobLog(place: Place, host: string, path: string): Promise<string> {
  const args = ['api', '--hostname', host, path];
  const allow = '--allow-escape-sequences';
  try {
    return await gh(place, args).catch((error: Error) => {
      // Newer versions print colors only when told to, older ones don't know the
      // option. `excerpt` takes them out.
      if (!String(error.cause).includes(allow)) throw error;
      return gh(place, [...args, allow]);
    });
  } catch (error) {
    if (/HTTP (?:404|410)/.test(String((error as Error).cause))) return '';
    throw error;
  }
}

/** Colors, and whatever else a terminal would act on. */
const TERMINAL =
  // eslint-disable-next-line no-control-regex
  /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|[\0-\x08\x0b\x0c\x0e-\x1f\x7f\ufeff]/g;

/**
 * The last error of a GitHub Actions log with what led to it. Everything after it
 * is cleaning up.
 */
export function excerpt(log: string): { text: string; shortened: boolean } {
  const lines = log
    .replace(TERMINAL, '')
    .split(/\r?\n/)
    .map((line) => line.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z /, '').trimEnd());
  const last = lines.map((line) => line.startsWith('##[error]')).lastIndexOf(true);
  const kept = (last < 0 ? lines : lines.slice(0, last + 1)).join('\n').trim();
  const text = kept.length > LOG_LIMIT ? kept.slice(-LOG_LIMIT).replace(/^[^\n]*\n/, '') : kept;
  return { text, shortened: text.length < kept.length };
}

// ── Reading ─────────────────────────────────────────────────────────────────

interface RepositoryAnswer {
  full_name?: unknown;
  default_branch?: unknown;
  parent?: RepositoryAnswer;
}
interface PullRequestAnswer {
  number?: unknown;
  html_url?: unknown;
  title?: unknown;
  state?: unknown;
  draft?: unknown;
  merged_at?: unknown;
  base?: { ref?: unknown };
  head?: { sha?: unknown; ref?: unknown };
}
interface CheckRun {
  id?: unknown;
  name?: unknown;
  status?: unknown;
  conclusion?: unknown;
  html_url?: unknown;
  app?: { slug?: unknown };
  output?: { title?: unknown; summary?: unknown; text?: unknown };
}
interface StatusAnswer {
  id?: unknown;
  context?: unknown;
  state?: unknown;
  description?: unknown;
  target_url?: unknown;
}

async function targetsOf(place: Place, { host, repository }: Remote) {
  const self = await api<RepositoryAnswer>(place, host, `repos/${repository}`);
  return [self.parent, self].flatMap((found) => {
    const { full_name: name, default_branch: branch } = found ?? {};
    if (typeof name !== 'string' || typeof branch !== 'string' || !REPOSITORY.test(name)) return [];
    // As configured, also after the repository was renamed on GitHub.
    return [{ repository: found === self ? repository : name, defaultBranch: branch }];
  });
}

type FoundPullRequest = PullRequest & { commit?: string };

async function pullRequests(
  place: Place,
  host: string,
  repository: string,
  owner: string,
  branch: string,
): Promise<FoundPullRequest[]> {
  const query = new URLSearchParams({
    head: `${owner}:${branch}`,
    state: 'all',
    sort: 'updated',
    direction: 'desc',
    per_page: '10',
  });
  const found = await api<PullRequestAnswer[]>(place, host, `repos/${repository}/pulls?${query}`);
  return found.flatMap((pull) => {
    const url = link(pull.html_url, host);
    if (typeof pull.number !== 'number' || !url || pull.head?.ref !== branch) return [];
    return [
      {
        number: pull.number,
        url,
        title: line(pull.title),
        state: pull.merged_at ? 'merged' : pull.state === 'open' ? 'open' : 'closed',
        draft: pull.draft === true,
        repository,
        base: line(pull.base?.ref),
        ...(typeof pull.head.sha === 'string' && { commit: pull.head.sha }),
      },
    ];
  });
}

function withoutCommit({ commit: _commit, ...pull }: FoundPullRequest): PullRequest {
  return pull;
}

async function checksOf(
  place: Place,
  host: string,
  repository: string,
  commit: string,
): Promise<GitHubCheck[]> {
  if (!/^[0-9a-f]{40,64}$/.test(commit)) return [];
  const at = `repos/${repository}/commits/${commit}`;
  const [runs, statuses] = await Promise.all([
    api<{ check_runs?: CheckRun[] }>(place, host, `${at}/check-runs?per_page=100`),
    api<{ statuses?: StatusAnswer[] }>(place, host, `${at}/status?per_page=100`),
  ]);
  const order = { failed: 0, pending: 1, passed: 2, skipped: 3 };
  return [
    ...(runs.check_runs ?? []).map((run): GitHubCheck => {
      const summary = line(run.output?.title);
      const url = link(run.html_url, host);
      return {
        id: String(run.id),
        name: line(run.name),
        state: stateOfRun(run),
        ...(url && { url }),
        ...(summary && { summary }),
        log: true,
      };
    }),
    ...(statuses.statuses ?? []).map((status): GitHubCheck => {
      const summary = line(status.description);
      // These lead to any service.
      const url = link(status.target_url);
      return {
        id: `status-${String(status.id)}`,
        name: line(status.context),
        state:
          status.state === 'success' ? 'passed' : status.state === 'pending' ? 'pending' : 'failed',
        ...(url && { url }),
        ...(summary && { summary }),
        log: false,
      };
    }),
  ].sort((a, b) => order[a.state] - order[b.state] || a.name.localeCompare(b.name));
}

function stateOfRun({ status, conclusion }: CheckRun): GitHubCheck['state'] {
  if (status !== 'completed') return 'pending';
  if (conclusion === 'success') return 'passed';
  // Someone has to press a button on GitHub first.
  if (conclusion === 'action_required') return 'pending';
  return ['failure', 'timed_out', 'startup_failure'].includes(String(conclusion))
    ? 'failed'
    : 'skipped';
}

/** From the last commit: what lies in the folder may be the agent's own text. */
async function templateOf({ ask }: Checkout): Promise<string> {
  const list = (...folders: string[]) =>
    ask(['ls-tree', '-z', '--name-only', 'HEAD', '--', ...folders]);
  const names = `${await list('.github/', 'docs/')}\0${await list()}`;
  const found = names
    .split('\0')
    .find((name) => /^(?:\.github\/|docs\/)?pull_request_template\.md$/i.test(name));
  return found ? (await ask(['cat-file', 'blob', `HEAD:${found}`])).slice(0, TEMPLATE_LIMIT) : '';
}

const line = (value: unknown): string =>
  typeof value === 'string'
    ? value
        .replace(/[\p{C}\s]+/gu, ' ')
        .trim()
        .slice(0, 300)
    : '';

function link(value: unknown, host?: string): string | undefined {
  try {
    const url = new URL(String(value));
    return url.protocol === 'https:' && (!host || url.hostname === host) ? url.href : undefined;
  } catch {
    return undefined;
  }
}

// ── gh ──────────────────────────────────────────────────────────────────────

async function api<T>(place: Place, host: string, path: string, body?: object): Promise<T> {
  const answer = await gh(
    place,
    [
      ...['api', '--hostname', host],
      ...['--header', 'Accept: application/vnd.github+json'],
      ...['--header', 'X-GitHub-Api-Version: 2022-11-28'],
      ...(body ? ['--method', 'POST', '--input', '-'] : []),
      path,
    ],
    body && JSON.stringify(body),
  );
  try {
    return JSON.parse(answer) as T;
  } catch {
    throw new WorkspaceError('GitHub gave an answer DeepCode does not understand.');
  }
}

/** An app that was opened from the Dock doesn't have the PATH of a terminal. */
async function findGh(root: string): Promise<string> {
  const folders = [
    ...(process.env.PATH ?? '').split(delimiter),
    ...['/opt/homebrew/bin', '/usr/local/bin', '/opt/local/bin', '/usr/bin', '/snap/bin'],
    ...['/home/linuxbrew/.linuxbrew/bin', join(homedir(), '.local/bin')],
  ];
  for (const folder of folders) {
    // A program from the checkout could be anything.
    if (!isAbsolute(folder) || !relative(root, folder).startsWith('..')) continue;
    const path = join(folder, process.platform === 'win32' ? 'gh.exe' : 'gh');
    if (
      await access(path, constants.X_OK).then(
        () => true,
        () => false,
      )
    )
      return path;
  }
  throw new WorkspaceError(
    'Pull requests and checks need the GitHub CLI, and it is not installed. Get it from https://cli.github.com, then run `gh auth login` in a terminal.',
  );
}

async function gh({ checkout, signal }: Place, args: string[], input?: string): Promise<string> {
  const path = await findGh(checkout.root);
  const { GH_DEBUG: _debug, DEBUG: _verbose, ...env } = gitSpawnEnv();
  const group = process.platform !== 'win32';
  return new Promise((resolve, reject) => {
    const child = spawn(path, args, {
      // Not in the checkout, whose configuration it would read.
      cwd: homedir(),
      env: { ...env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', NO_COLOR: '1' },
      detached: group,
    });
    const stop = AbortSignal.any([signal, AbortSignal.timeout(TIME_LIMIT)]);
    const cancel = () => {
      try {
        if (group && child.pid) process.kill(-child.pid, 'SIGTERM');
        else child.kill();
      } catch {
        // Already gone.
      }
    };
    stop.addEventListener('abort', cancel, { once: true });
    const out: Buffer[] = [];
    let size = 0;
    let err = '';
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > OUTPUT_LIMIT) cancel();
      else out.push(chunk);
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => (err = (err + chunk).slice(-4_000)));
    const fail = (message: string) =>
      reject(new WorkspaceError(withoutCredentials(message).slice(0, 600), { cause: err }));
    child.on('error', (error) => fail(error.message));
    child.on('close', (code) => {
      stop.removeEventListener('abort', cancel);
      const text = Buffer.concat(out).toString('utf8');
      if (code === 0) resolve(text);
      else if (signal.aborted) fail('Cancelled');
      else if (stop.aborted) fail('GitHub did not answer in time.');
      else if (size > OUTPUT_LIMIT) fail("GitHub's answer is too large.");
      else fail(explain(code, text, err));
    });
    child.stdin.on('error', () => undefined);
    child.stdin.end(input);
  });
}

function explain(code: number | null, answer: string, err: string): string {
  if (code === 4 || /gh auth login|HTTP 401/.test(err))
    return 'The GitHub CLI is not signed in. Run `gh auth login` in a terminal, then try again.';
  let said = '';
  try {
    const { message, errors } = JSON.parse(answer) as {
      message?: unknown;
      errors?: Array<{ message?: unknown } | string>;
    };
    const details = (Array.isArray(errors) ? errors : [])
      .map((error) => (typeof error === 'string' ? error : line(error?.message)))
      .filter(Boolean);
    said = [line(message), ...details].filter(Boolean).join(': ');
  } catch {
    // Not from GitHub, for example no network.
  }
  if (/HTTP 404/.test(err))
    return 'GitHub does not know this repository, or your account may not see it. `gh auth status` shows the account.';
  return said || err.trim() || `gh exited with code ${code}`;
}
