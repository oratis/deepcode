import type { WorkspaceRecord } from '@deepcode/protocol';
import { describe, expect, it } from 'vitest';
import {
  belongsToProject,
  groupByWorkspace,
  newWorkspaceSource,
  untilUsable,
  workspaceAt,
  workspaceNotice,
  workspaceProgress,
} from './workspaces.js';

const workspace = (id: string, over: Partial<WorkspaceRecord> = {}): WorkspaceRecord => ({
  id,
  name: id,
  source: '/repo',
  path: `/data/worktrees/${id}`,
  branch: `task/${id}`,
  baseRef: 'HEAD',
  baseCommit: 'abc',
  state: 'ready',
  setup: 'none',
  createdAt: '',
  updatedAt: '',
  ...over,
});

describe('grouping', () => {
  it('puts a session under the workspace it runs in and leaves the rest', () => {
    const sessions = [
      { id: 'in', cwd: '/data/worktrees/one/' },
      { id: 'main', cwd: '/repo' },
      { id: 'prefix', cwd: '/data/worktrees/one-more' },
      { id: 'legacy', cwd: '' },
    ];
    const { groups, rest } = groupByWorkspace([workspace('one'), workspace('two')], sessions);
    expect(groups.map((g) => [g.workspace.id, g.sessions.map((s) => s.id)])).toEqual([
      ['one', ['in']],
      ['two', []],
    ]);
    expect(rest.map((s) => s.id)).toEqual(['main', 'prefix', 'legacy']);
  });

  it('keeps the sessions of an archived workspace listed', () => {
    const gone = workspace('gone', { state: 'archived' });
    const session = { id: 's', cwd: gone.path };
    expect(groupByWorkspace([gone], [session])).toEqual({ groups: [], rest: [session] });
    expect(workspaceAt([gone], gone.path)).toBe(gone);
  });

  it('changes nothing without workspaces', () => {
    const sessions = [{ cwd: '/repo' }, { cwd: '/other' }];
    expect(groupByWorkspace([], sessions)).toEqual({ groups: [], rest: sessions });
  });
});

describe('project of a workspace', () => {
  const one = workspace('one');
  it('recognises the repository, a folder in it, and the workspace itself', () => {
    expect(belongsToProject(one, '/repo')).toBe(true);
    expect(belongsToProject(one, '/repo/packages/core')).toBe(true);
    expect(belongsToProject(one, one.path)).toBe(true);
    expect(belongsToProject(one, '/repo-two')).toBe(false);
  });

  it('starts the next workspace from the repository, not from a workspace', () => {
    expect(newWorkspaceSource([one], one.path)).toBe('/repo');
    expect(newWorkspaceSource([one], '/repo/packages')).toBe('/repo/packages');
  });
});

describe('notices', () => {
  it('says an unapproved setup script did not run', () => {
    const notice = workspaceNotice(workspace('w', { setup: 'awaiting-trust' }));
    expect(notice?.label).toBe('Setup not approved');
    expect(notice?.text).toContain('has not been approved, so it has not run');
  });

  it('is silent for a workspace that is simply ready', () => {
    expect(workspaceNotice(workspace('w'))).toBeNull();
    expect(workspaceNotice(workspace('w', { setup: 'succeeded' }))).toBeNull();
  });

  it.each([
    ['creating', 'Creating…'],
    ['missing', 'Folder missing'],
    ['setup-failed', 'Setup failed'],
    ['archived', 'Archived'],
  ] as const)('names the state %s', (state, label) => {
    expect(workspaceNotice(workspace('w', { state }))?.label).toBe(label);
  });

  it('passes on the server’s reason', () => {
    const failed = workspace('w', { state: 'setup-failed', error: 'pnpm exited with 1' });
    expect(workspaceNotice(failed)?.text).toContain('pnpm exited with 1');
  });

  it('summarises progress only when there is some', () => {
    const status = (dirtyFiles: number, ahead: number) => ({ workspaceId: 'w', dirtyFiles, ahead });
    expect(workspaceProgress(undefined)).toBeNull();
    expect(workspaceProgress(status(0, 0))).toBeNull();
    expect(workspaceProgress(status(3, 2))).toBe('3 changed · 2 ahead');
    expect(workspaceProgress(status(0, 1))).toBe('1 ahead');
  });
});

describe('untilUsable', () => {
  const instantly = async (): Promise<void> => undefined;

  it('returns a ready workspace without asking again', async () => {
    const ready = workspace('w');
    await expect(
      untilUsable(ready, () => Promise.reject(new Error('should not ask')), instantly),
    ).resolves.toBe(ready);
  });

  it('follows one that is still being created', async () => {
    const states = [workspace('w', { state: 'creating' }), workspace('w')];
    const made = await untilUsable(
      workspace('w', { state: 'creating' }),
      async () => [states.shift()!],
      instantly,
    );
    expect(made.state).toBe('ready');
  });

  it('gives the reason when creation fails, and stops waiting eventually', async () => {
    const creating = workspace('w', { state: 'creating' });
    await expect(
      untilUsable(
        creating,
        async () => [workspace('w', { state: 'missing', error: 'disk full' })],
        instantly,
      ),
    ).rejects.toThrow('disk full');
    await expect(untilUsable(creating, async () => [], instantly)).rejects.toThrow(
      'could not be created',
    );
    await expect(untilUsable(creating, async () => [creating], instantly, 3)).rejects.toThrow(
      'still being created',
    );
  });
});
