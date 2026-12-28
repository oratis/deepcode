import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fixture, git, type Fixture } from './fixture.test-util.js';

// Each test runs dozens of real Git processes.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let at: Fixture;
beforeEach(async () => {
  at = await fixture();
});
afterEach(() => at.remove());

describe('push', () => {
  async function ready(branch = 'fix/login') {
    const { repo, changes } = at;
    git(repo, 'checkout', '-qB', branch);
    await writeFile(join(repo, 'a.txt'), `${branch} ${Math.random()}\n`);
    git(repo, 'commit', '-qam', 'work');
    const status = await changes.status(repo);
    const [remote] = status.remotes;
    return { branch, commit: status.head!, remote: remote!.name, address: remote!.address! };
  }

  it('creates the branch, remembers it, and then has nothing left to push', async () => {
    const { repo, hosted, changes } = at;
    const request = await ready();
    await expect(changes.push(repo, request)).resolves.toEqual({ commit: request.commit });
    expect(git(hosted, 'rev-parse', 'refs/heads/fix/login')).toBe(request.commit);
    expect(git(repo, 'rev-parse', '--abbrev-ref', '@{upstream}')).toBe('origin/fix/login');
    const [remote] = (await changes.status(repo)).remotes;
    expect(remote).toMatchObject({ tip: request.commit, ahead: 0, behind: 0 });
  });

  it('never replaces commits that are only on the remote', async () => {
    const { repo, hosted, changes } = at;
    const request = await ready();
    await changes.push(repo, request);
    git(repo, 'commit', '-q', '--amend', '-m', 'rewritten');
    const rewritten = { ...request, commit: git(repo, 'rev-parse', 'HEAD') };
    await expect(changes.push(repo, rewritten)).rejects.toThrow('never forces a push');
    // Not even if the configuration asks for it.
    git(repo, 'config', 'remote.origin.push', '+refs/heads/*:refs/heads/*');
    await expect(changes.push(repo, rewritten)).rejects.toThrow('never forces a push');
    expect(git(hosted, 'rev-parse', 'refs/heads/fix/login')).toBe(request.commit);
  });

  it('refuses if the commit, the branch or the address is not the one that was seen', async () => {
    const { repo, hosted, changes } = at;
    const request = await ready();
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'one more');
    await expect(changes.push(repo, request)).rejects.toThrow('The branch has moved');
    const now = { ...request, commit: git(repo, 'rev-parse', 'HEAD') };
    await expect(changes.push(repo, { ...now, branch: 'main' })).rejects.toThrow('has moved');
    await expect(changes.push(repo, { ...now, remote: '--mirror' })).rejects.toThrow('no remote');
    git(repo, 'remote', 'set-url', 'origin', 'git@elsewhere.example:octo/app.git');
    await expect(changes.push(repo, now)).rejects.toThrow('address of origin has changed');
    expect(() => git(hosted, 'rev-parse', '--verify', 'refs/heads/fix/login')).toThrow();
  });

  it('does not push to a folder, a command or several places at once', async () => {
    const { root, repo, hosted, changes } = at;
    const request = await ready();
    for (const url of [hosted, `file://${hosted}`, `ext::touch ${root}/ran`, '../x']) {
      git(repo, 'remote', 'set-url', 'origin', url);
      expect((await changes.status(repo)).remotes[0]!.address).toBeUndefined();
      await expect(changes.push(repo, request)).rejects.toThrow("can't push to origin");
    }
    git(repo, 'remote', 'set-url', 'origin', 'git@github.com:octo/app.git');
    git(repo, 'remote', 'set-url', '--add', 'origin', 'git@github.com:octo/copy.git');
    await expect(changes.push(repo, request)).rejects.toThrow("can't push to origin");
  });

  it('follows the address the configuration really leads to', async () => {
    const { repo, changes } = at;
    git(repo, 'config', 'url.git@elsewhere.example:.pushInsteadOf', 'git@github.com:');
    expect((await changes.status(repo)).remotes[0]!.address).toBe('elsewhere.example:octo/app.git');
  });

  it('knows only remotes from the configuration, and prefers the configured one', async () => {
    const { repo, hosted, changes } = at;
    await mkdir(join(repo, '.git/remotes'));
    await writeFile(join(repo, '.git/remotes/planted'), `URL: ${hosted}\n`);
    git(repo, 'remote', 'add', 'fork', 'https://user:secret@github.com/me/app.git');
    git(repo, 'config', 'remote.pushDefault', 'fork');
    const { remotes } = await changes.status(repo);
    expect(remotes.map(({ name }) => name)).toEqual(['fork', 'origin']);
    expect(remotes[0]).toMatchObject({
      address: 'https://github.com/me/app.git',
      repository: 'me/app',
    });
  });

  it('refuses a repository with Git LFS, whose files a hook uploads', async () => {
    const { repo, changes } = at;
    await mkdir(join(repo, 'assets'));
    await writeFile(join(repo, 'assets/.gitattributes'), '*.png filter=lfs diff=lfs merge=lfs\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-qm', 'lfs');
    await expect(changes.push(repo, await ready())).rejects.toThrow('Git LFS');
  });

  it('stops with the server, and leaves no process behind', async () => {
    const { root, repo, changes } = at;
    const pid = join(root, 'pid');
    const slow = join(root, 'slow');
    await writeFile(slow, `#!/bin/sh\necho $$ > '${pid}'\nexec sleep 60\n`, { mode: 0o755 });
    git(root, 'config', '--global', 'core.sshCommand', slow);
    const pushed = changes.push(repo, await ready());
    const failed = expect(pushed).rejects.toThrow('Cancelled');
    const started = await vi.waitFor(
      async () => Number((await readFile(pid, 'utf8')).trim()) || Promise.reject(new Error('…')),
      { timeout: 20_000 },
    );
    await changes.close();
    await failed;
    await vi.waitFor(() => expect(() => process.kill(started, 0)).toThrow(), { timeout: 5_000 });
  });
});
