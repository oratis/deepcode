import type { ChangesGitHubResult, ChangesRemote, ChangesStatusResult } from '@deepcode/protocol';
import { describe, expect, it, vi } from 'vitest';
import { branchTitle, Delivery, gitHubRemote, isOnGitHub, unpushed } from './delivery.js';

const remote = (over: Partial<ChangesRemote> = {}): ChangesRemote => ({
  name: 'origin',
  address: 'github.com:octo/app.git',
  host: 'github.com',
  repository: 'octo/app',
  tip: 'a',
  ahead: 0,
  behind: 0,
  ...over,
});
const status = (over: Partial<ChangesStatusResult> = {}): ChangesStatusResult => ({
  repository: true,
  branch: 'task/fix-login',
  head: 'b',
  commits: [{ id: 'b', subject: 'Second' }],
  ahead: 1,
  remotes: [remote()],
  skippedHooks: [],
  refused: {},
  ...over,
});
const github: ChangesGitHubResult = { targets: [], repository: 'octo/app', checks: [] };

type Request = ConstructorParameters<typeof Delivery>[0];
const settle = () => new Promise((resolve) => setTimeout(resolve));

function setup(answer: (method: string, thread: string, params: object) => unknown) {
  const request = vi.fn(async (...args: [string, string, object]) => answer(...args));
  const delivery = new Delivery(request as unknown as Request);
  const methods = () => request.mock.calls.map(([method, thread]) => `${method} ${thread}`);
  return { delivery, request, methods };
}

describe('Delivery', () => {
  it('never shows one session what was read for another', async () => {
    const waiting: Array<(value: unknown) => void> = [];
    const { delivery } = setup(() => new Promise((resolve) => waiting.push(resolve)));
    delivery.show('A');
    const first = delivery.refresh();
    delivery.show('B');
    const second = delivery.refresh();
    waiting[1]!(status({ branch: 'b' }));
    await second;
    waiting[0]!(status({ branch: 'a' }));
    await first;
    expect(delivery.getState().status!.branch).toBe('b');
    delivery.show(null);
    expect(delivery.getState().status).toBeNull();
  });

  it('acts in the session on screen, and reads what became of it either way', async () => {
    const { delivery, methods } = setup((method) => {
      if (method === 'changes/commit') throw new Error('invalid_request: a has changed');
      return method === 'changes/github' ? github : status();
    });
    const request = { branch: 'b', head: '', message: 'm', files: [] };
    await expect(delivery.commit(request)).rejects.toThrow('No session');
    delivery.show('A');
    await expect(delivery.commit(request)).rejects.toThrow('a has changed');
    expect(methods()).toEqual(['changes/commit A', 'changes/status A']);
    await delivery.push({ branch: 'b', commit: 'b', remote: 'origin', address: 'x' });
    await settle();
    expect(methods().slice(2)).toEqual(['changes/push A', 'changes/status A', 'changes/github A']);
    expect(delivery.getState().github).toEqual(github);
  });

  it('keeps what it knows when GitHub does not answer', async () => {
    let fails = false;
    const { delivery } = setup((method) => {
      if (method === 'changes/github' && fails) throw new Error('internal_error: no such host');
      return method === 'changes/github' ? github : status();
    });
    delivery.show('A');
    await delivery.refresh();
    await delivery.refreshGitHub();
    fails = true;
    await delivery.refreshGitHub();
    expect(delivery.getState()).toMatchObject({
      github,
      githubLoading: false,
      githubError: 'no such host',
    });
  });
});

describe('what the panel derives', () => {
  it('asks GitHub unasked only about a branch that is there', () => {
    expect(isOnGitHub(status())).toBe(true);
    expect(isOnGitHub(status({ remotes: [remote({ tip: undefined })] }))).toBe(false);
    expect(isOnGitHub(status({ remotes: [remote({ host: 'gitlab.example' })] }))).toBe(false);
    expect(isOnGitHub(status({ remotes: [remote({ repository: undefined })] }))).toBe(false);
    expect(isOnGitHub(null)).toBe(false);
    // The remote that has the branch, before one that could.
    const remotes = [remote({ tip: undefined }), remote({ name: 'fork' })];
    expect(gitHubRemote(status({ remotes }))!.name).toBe('fork');
  });

  it('counts all commits for a new branch, and the missing ones for a known one', () => {
    const now = status({ ahead: 5 });
    expect(unpushed(now, remote({ tip: undefined }))).toBe(5);
    expect(unpushed(now, remote({ ahead: 2 }))).toBe(2);
  });

  it('proposes a title from the first commit, or from the branch', () => {
    const commits = [
      { id: 'b', subject: 'Second' },
      { id: 'a', subject: 'First' },
    ];
    expect(branchTitle(status({ commits, ahead: 2 }))).toBe('First');
    // The list ends before the first one.
    expect(branchTitle(status({ commits, ahead: 80 }))).toBe('fix login');
  });
});
