import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fixture, git, type Fixture } from './fixture.test-util.js';
import { excerpt } from './github.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let at: Fixture;
/** What the stand-in for gh was called with. */
let calls: () => Promise<Array<{ args: string[]; input: string; cwd: string; debug?: string }>>;
/** Paths of the API, and what GitHub answers. */
let answers: (given: Record<string, unknown>) => Promise<void>;

const SELF = { full_name: 'octo/app', default_branch: 'main' };

beforeEach(async () => {
  at = await fixture();
  const bin = join(at.root, 'bin');
  const log = join(at.root, 'gh.log');
  const known = join(at.root, 'gh.json');
  await mkdir(bin);
  await writeFile(
    join(bin, 'gh'),
    `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const input = args.includes('--input') ? fs.readFileSync(0, 'utf8') : '';
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, input, cwd: process.cwd(), debug: process.env.GH_DEBUG }) + '\\n');
const answers = JSON.parse(fs.readFileSync(${JSON.stringify(known)}, 'utf8'));
const path = args.filter((arg) => arg !== '--allow-escape-sequences').at(-1);
const key = Object.keys(answers).find((k) => k === (input ? 'POST ' : '') + path || (k.endsWith('*') && path.startsWith(k.slice(0, -1))));
if (key === undefined) { console.error('gh: Not Found (HTTP 404)'); process.stdout.write('{"message":"Not Found"}'); process.exitCode = 1; }
else if (answers[key]?.colored && !args.includes('--allow-escape-sequences')) { console.error('the response contains terminal escape sequences; pass --allow-escape-sequences to output it anyway'); process.exitCode = 1; }
else if (answers[key]?.colored) process.stdout.write(answers[key].colored);
else if (answers[key]?.fails) { console.error(answers[key].fails); process.stdout.write(answers[key].body ?? ''); process.exitCode = answers[key].code ?? 1; }
else process.stdout.write(typeof answers[key] === 'string' ? answers[key] : JSON.stringify(answers[key]));
`,
  );
  await chmod(join(bin, 'gh'), 0o755);
  vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH}`);
  calls = async () =>
    (await readFile(log, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
  answers = (given) => writeFile(known, JSON.stringify(given));
});
afterEach(() => at.remove());

/** A branch with a commit that has been pushed. */
async function pushed(): Promise<string> {
  const { repo } = at;
  git(repo, 'checkout', '-qb', 'fix/login');
  await writeFile(join(repo, 'a.txt'), 'changed\n');
  git(repo, 'commit', '-qam', 'Fix the login');
  git(repo, 'push', '-q', 'origin', 'fix/login');
  return git(repo, 'rev-parse', 'HEAD');
}

const pull = (number: number, over: object = {}) => ({
  number,
  html_url: `https://github.com/octo/app/pull/${number}`,
  title: 'Fix the login',
  state: 'open',
  draft: false,
  merged_at: null,
  base: { ref: 'main' },
  head: { ref: 'fix/login', sha: 'b'.repeat(40) },
  ...over,
});

describe('the state on GitHub', () => {
  it('finds the open pull request and its checks, failed ones first', async () => {
    await pushed();
    const at40 = `repos/octo/app/commits/${'b'.repeat(40)}`;
    await answers({
      'repos/octo/app': SELF,
      'repos/octo/app/pulls?*': [pull(8, { state: 'closed' }), pull(7)],
      [`${at40}/check-runs?per_page=100`]: {
        check_runs: [
          { id: 1, name: 'lint', status: 'completed', conclusion: 'success' },
          { id: 2, name: 'old', status: 'completed', conclusion: 'cancelled' },
          { id: 3, name: 'build', status: 'in_progress', conclusion: null },
          {
            id: 4,
            name: 'test',
            status: 'completed',
            conclusion: 'failure',
            html_url: 'https://github.com/octo/app/actions/runs/9/job/4',
            output: { title: '1 test\nfailed' },
          },
        ],
      },
      [`${at40}/status?per_page=100`]: {
        statuses: [
          { id: 5, context: 'deploy', state: 'error', target_url: 'javascript:alert(1)' },
          { id: 6, context: 'cla', state: 'success', target_url: 'https://cla.example/1' },
        ],
      },
    });
    const state = await at.changes.github(at.repo, 'origin');
    expect(state).toMatchObject({
      pullRequest: { number: 7, state: 'open', repository: 'octo/app', base: 'main' },
      targets: [{ repository: 'octo/app', defaultBranch: 'main' }],
      commit: 'b'.repeat(40),
      repository: 'octo/app',
    });
    expect(state.checks).toEqual([
      { id: 'status-5', name: 'deploy', state: 'failed', log: false },
      {
        id: '4',
        name: 'test',
        state: 'failed',
        url: 'https://github.com/octo/app/actions/runs/9/job/4',
        summary: '1 test failed',
        log: true,
      },
      { id: '3', name: 'build', state: 'pending', log: true },
      { id: 'status-6', name: 'cla', state: 'passed', url: 'https://cla.example/1', log: false },
      { id: '1', name: 'lint', state: 'passed', log: true },
      { id: '2', name: 'old', state: 'skipped', log: true },
    ]);
    // Asked for this branch of this owner, away from the checkout.
    const asked = await calls();
    const query = asked.map(({ args }) => args.at(-1)!).find((path) => path.includes('/pulls?'));
    expect(new URLSearchParams(query!.split('?')[1]).get('head')).toBe('octo:fix/login');
    expect(asked.every(({ cwd }) => !cwd.startsWith(at.repo))).toBe(true);
    expect(asked.every(({ args }) => args[0] === 'api' && args[2] === 'github.com')).toBe(true);
  });

  it('without a pull request, takes the checks of the pushed commit and offers the template', async () => {
    await mkdir(join(at.repo, '.github'));
    await writeFile(join(at.repo, '.github/PULL_REQUEST_TEMPLATE.md'), '## Summary\n');
    git(at.repo, 'add', '-A');
    git(at.repo, 'commit', '-qm', 'template');
    const commit = await pushed();
    // Not committed, so not the repository's.
    await writeFile(join(at.repo, '.github/PULL_REQUEST_TEMPLATE.md'), 'something else');
    await answers({
      'repos/octo/app': SELF,
      'repos/octo/app/pulls?*': [],
      [`repos/octo/app/commits/${commit}/check-runs?per_page=100`]: { check_runs: [] },
      [`repos/octo/app/commits/${commit}/status?per_page=100`]: { statuses: [] },
    });
    expect(await at.changes.github(at.repo, 'origin')).toEqual({
      targets: [{ repository: 'octo/app', defaultBranch: 'main' }],
      template: '## Summary',
      commit,
      repository: 'octo/app',
      checks: [],
    });
  });

  it('says what is missing: gh, a sign-in, access, or GitHub itself', async () => {
    const ask = () => at.changes.github(at.repo, 'origin');
    await answers({});
    await expect(ask()).rejects.toThrow('GitHub does not know this repository');
    await answers({ 'repos/octo/app': { fails: 'To get started, run: gh auth login', code: 4 } });
    await expect(ask()).rejects.toThrow('not signed in');
    await answers({ 'repos/octo/app': { fails: 'dial tcp: no such host' } });
    await expect(ask()).rejects.toThrow('no such host');
    await answers({ 'repos/octo/app': '<html>' });
    await expect(ask()).rejects.toThrow('does not understand');
    git(at.repo, 'remote', 'set-url', 'origin', 'git@gitlab.example:a/b/c.git');
    await expect(ask()).rejects.toThrow('not the address of a repository on GitHub');
  });

  it('does not run a gh the repository brings, and keeps gh from logging tokens', async () => {
    await answers({ 'repos/octo/app': { fails: 'the right one' } });
    const planted = await at.trap('planted');
    const inside = join(at.repo, 'node_modules/.bin');
    await mkdir(inside, { recursive: true });
    await writeFile(join(inside, 'gh'), `#!/bin/sh\nexec '${planted.program}'\n`, { mode: 0o755 });
    vi.stubEnv('PATH', [inside, './node_modules/.bin', process.env.PATH].join(delimiter));
    vi.stubEnv('GH_DEBUG', 'api');
    await expect(at.changes.github(at.repo, 'origin')).rejects.toThrow('the right one');
    expect(await planted.sprung()).toBe(false);
    expect((await calls())[0]!.debug).toBeUndefined();
  });
});

describe('opening a pull request', () => {
  const draft = {
    remote: 'origin',
    branch: 'fix/login',
    repository: 'octo/app',
    base: 'main',
    title: 'Fix the login; $(touch pwned) `x` @file',
    body: '--body\n"quoted" \\ ü\n',
    draft: true,
  };

  it('sends exactly what was confirmed, as data', async () => {
    const commit = await pushed();
    await answers({ 'repos/octo/app': SELF, 'POST repos/octo/app/pulls': pull(12) });
    await expect(at.changes.openPullRequest(at.repo, { ...draft, commit })).resolves.toEqual({
      number: 12,
      url: 'https://github.com/octo/app/pull/12',
    });
    const { args, input } = (await calls()).at(-1)!;
    expect(JSON.parse(input)).toEqual({
      title: draft.title,
      body: draft.body,
      base: 'main',
      head: 'fix/login',
      draft: true,
    });
    expect(args.join(' ')).not.toContain('login;');
  });

  it('goes from a fork to its original, and nowhere else', async () => {
    const commit = await pushed();
    await answers({
      'repos/octo/app': { ...SELF, parent: { full_name: 'upstream/app', default_branch: 'dev' } },
      'POST repos/upstream/app/pulls': pull(3),
    });
    await at.changes.openPullRequest(at.repo, {
      ...draft,
      commit,
      repository: 'upstream/app',
      base: 'dev',
    });
    expect(JSON.parse((await calls()).at(-1)!.input)).toMatchObject({
      head: 'octo:fix/login',
      head_repo: 'app',
      base: 'dev',
    });
    await expect(
      at.changes.openPullRequest(at.repo, { ...draft, commit, repository: 'someone/else' }),
    ).rejects.toThrow("can't open a pull request there");
  });

  it('refuses what was not pushed, moved, or makes no sense', async () => {
    const commit = await pushed();
    await answers({ 'repos/octo/app': SELF });
    const open = (over: object) =>
      at.changes.openPullRequest(at.repo, { ...draft, commit, ...over });
    await expect(open({ base: 'fix/login' })).rejects.toThrow('into itself');
    await expect(open({ base: '--x y' })).rejects.toThrow('not the name of a branch');
    await expect(open({ title: 'two\nlines' })).rejects.toThrow('one line');
    git(at.repo, 'commit', '-q', '--allow-empty', '-m', 'more');
    await expect(open({})).rejects.toThrow('has moved');
    const now = git(at.repo, 'rev-parse', 'HEAD');
    await expect(open({ commit: now })).rejects.toThrow('Push fix/login first');
  });

  it("passes on GitHub's own reason", async () => {
    const commit = await pushed();
    await answers({
      'repos/octo/app': SELF,
      'POST repos/octo/app/pulls': {
        fails: 'gh: Validation Failed (HTTP 422)',
        body: JSON.stringify({
          message: 'Validation Failed',
          errors: [{ message: 'A pull request already exists for octo:fix/login.' }],
        }),
      },
    });
    await expect(at.changes.openPullRequest(at.repo, { ...draft, commit })).rejects.toThrow(
      'Validation Failed: A pull request already exists for octo:fix/login.',
    );
  });
});

describe('the log of a check', () => {
  const read = (checkId: string, repository = 'octo/app') =>
    at.changes.checkLog(at.repo, { remote: 'origin', repository, checkId });

  it('comes from the job, or else from what the check says about itself', async () => {
    await answers({
      'repos/octo/app': SELF,
      'repos/octo/app/check-runs/4': { app: { slug: 'github-actions' } },
      'repos/octo/app/actions/jobs/4/logs':
        '2026-12-26T01:02:03.4Z \u001b[31mexpected 1\u001b[0m\n2026-12-26T01:02:03.5Z ##[error]Process completed with exit code 1.\n2026-12-26T01:02:04.0Z Cleaning up\n',
      'repos/octo/app/check-runs/5': { output: { title: 'Coverage fell', summary: 'by 3%' } },
    });
    await expect(read('4')).resolves.toEqual({
      text: 'expected 1\n##[error]Process completed with exit code 1.',
      shortened: false,
    });
    await expect(read('5')).resolves.toEqual({
      text: 'Coverage fell\n\nby 3%',
      shortened: false,
    });
  });

  it('is read from a gh that wants to be asked for colors, too', async () => {
    await answers({
      'repos/octo/app': SELF,
      'repos/octo/app/check-runs/4': { app: { slug: 'github-actions' } },
      'repos/octo/app/actions/jobs/4/logs': { colored: '\u001b[31mred\u001b[0m\n' },
    });
    await expect(read('4')).resolves.toEqual({ text: 'red', shortened: false });
  });

  it('may be gone, but a failure to read it is not the same', async () => {
    const check = { app: { slug: 'github-actions' }, output: { title: 'Job failed' } };
    await answers({ 'repos/octo/app': SELF, 'repos/octo/app/check-runs/4': check });
    await expect(read('4')).resolves.toEqual({ text: 'Job failed', shortened: false });
    await answers({
      'repos/octo/app': SELF,
      'repos/octo/app/check-runs/4': check,
      'repos/octo/app/actions/jobs/4/logs': { fails: 'dial tcp: no such host' },
    });
    await expect(read('4')).rejects.toThrow('no such host');
  });

  it('is only read where the checks of this branch ran', async () => {
    await answers({ 'repos/octo/app': SELF });
    await expect(read('4', 'someone/else')).rejects.toThrow('not where these checks ran');
    await expect(read('4/../../secrets')).rejects.toThrow('no output to read');
  });

  it('keeps the end of a long one', () => {
    const lines = Array.from({ length: 5_000 }, (_, line) => `line ${line}`);
    const { text, shortened } = excerpt([...lines, '##[error]last', 'after'].join('\n'));
    expect(shortened).toBe(true);
    expect(text.length).toBeLessThanOrEqual(16_000);
    expect(text).toMatch(/^line \d+\n[\s\S]*\nline 4999\n##\[error\]last$/);
  });
});
