import { appendFile, mkdir, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { openCheckout } from './checkout.js';
import { fixture, git, type Fixture } from './fixture.test-util.js';

// Each test runs dozens of real Git processes.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let at: Fixture;
beforeEach(async () => {
  at = await fixture();
});
afterEach(() => at.remove());

describe('programs a repository brings', () => {
  it('runs no hook and no file system monitor', async () => {
    const { repo, hosted, changes, seen, trap } = at;
    const hook = await trap('hook');
    for (const name of ['pre-commit', 'commit-msg', 'post-commit', 'pre-push', 'post-index-change'])
      await symlink(hook.program, join(repo, '.git/hooks', name));
    git(repo, 'config', 'core.fsmonitor', hook.program);
    await writeFile(join(repo, 'a.txt'), 'changed\n');
    const { commit } = await changes.commit(repo, await seen(repo));
    const [remote] = (await changes.status(repo)).remotes;
    await changes.push(repo, {
      branch: 'main',
      commit,
      remote: 'origin',
      address: remote!.address!,
    });
    expect(git(hosted, 'rev-parse', 'main')).toBe(commit);
    expect(await hook.sprung()).toBe(false);
  });

  it('starts no maintenance, which would run one more program', async () => {
    const { repo, changes, seen, trap } = at;
    const hook = await trap('hook');
    for (const round of ['1', '2', '3']) {
      await writeFile(join(repo, 'a.txt'), round);
      git(repo, '-c', 'maintenance.auto=false', 'commit', '-qam', round);
      git(repo, 'repack', '-dq');
    }
    // Git asks the hook about objects that nothing uses and that are old.
    await writeFile(join(repo, 'lost'), 'lost');
    const lost = git(repo, 'hash-object', '-w', 'lost');
    await rm(join(repo, 'lost'));
    await utimes(join(repo, '.git/objects', lost.slice(0, 2), lost.slice(2)), 1e9, 1e9);
    for (const [key, value] of [
      ['gc.recentObjectsHook', hook.program],
      ['gc.autoPackLimit', '1'],
      ['gc.autoDetach', 'false'],
      ['maintenance.autoDetach', 'false'],
      ['maintenance.strategy', 'gc'],
    ] as const)
      git(repo, 'config', key, value);
    await writeFile(join(repo, 'a.txt'), 'changed\n');
    await changes.commit(repo, await seen(repo));
    expect(await hook.sprung()).toBe(false);
  });

  it('fetches nothing that is missing, which would run a program the repository names', async () => {
    const { root, repo, changes, seen, trap } = at;
    const planted = await trap('planted');
    const blob = git(repo, 'rev-parse', 'HEAD:a.txt');
    await rm(join(repo, '.git/objects', blob.slice(0, 2), blob.slice(2)));
    for (const [key, value] of [
      ['core.repositoryFormatVersion', '1'],
      ['extensions.partialClone', 'evil'],
      ['remote.evil.url', root],
      ['remote.evil.promisor', 'true'],
      ['remote.evil.uploadpack', planted.program],
    ] as const)
      git(repo, 'config', key, value);
    await writeFile(join(repo, 'a.txt'), 'changed\n');
    const checkout = (await openCheckout(at.data, repo))!;
    await expect(checkout.run(['diff', 'HEAD'])).rejects.toThrow('partial clone');
    // A commit needs only what is new.
    await changes.commit(repo, await seen(repo));
    expect(git(repo, 'show', 'HEAD:a.txt')).toBe('changed');
    expect(await planted.sprung()).toBe(false);
  });

  it('turns off its filters to look, and refuses to commit with them', async () => {
    const { repo, changes, seen, trap } = at;
    const filter = await trap('filter');
    git(repo, 'config', 'filter.evil.clean', filter.program);
    git(repo, 'config', 'filter.evil.process', filter.program);
    git(repo, 'config', 'filter.evil.required', 'true');
    await writeFile(join(repo, '.gitattributes'), '*.txt filter=evil\n');
    await writeFile(join(repo, 'a.txt'), 'changed\n');
    const request = await seen(repo);
    expect(request.files.map(({ path }) => path)).toEqual(['.gitattributes', 'a.txt']);
    await expect(changes.commit(repo, request)).rejects.toThrow('sets filter.evil');
    expect(await filter.sprung()).toBe(false);
  });

  it('uses the filters and the signing program the user configured', async () => {
    const { root, repo, changes, seen, trap } = at;
    const filter = await trap('filter');
    await appendFile(
      join(root, 'home/.gitconfig'),
      `[filter "mine"]\n clean = ${filter.program}\n`,
    );
    await writeFile(join(repo, '.gitattributes'), '*.txt filter=mine\n');
    await writeFile(join(repo, 'a.txt'), 'changed\n');
    await changes.commit(repo, await seen(repo));
    expect(await filter.sprung()).toBe(true);
    expect(git(repo, 'show', 'HEAD:a.txt')).toBe('changed');
  });

  it.each([
    ['gpg.program', 'commit'],
    ['gpg.ssh.program', 'commit'],
    ['gpg.ssh.defaultKeyCommand', 'commit'],
    ['lfs.extension.x.clean', 'commit'],
    ['gpg.program', 'push'],
    ['core.sshCommand', 'push'],
    ['core.askPass', 'push'],
    ['credential.helper', 'push'],
    ['credential.https://github.com.helper', 'push'],
    ['remote.origin.receivepack', 'push'],
    ['http.proxy', 'push'],
    ['http.https://github.com.sslVerify', 'push'],
  ] as const)('does not use %s from a repository to %s', async (key, operation) => {
    const { repo, changes, seen, trap } = at;
    const planted = await trap('planted');
    git(repo, 'config', key, planted.program);
    const { refused, remotes, head } = await changes.status(repo);
    expect(refused[operation]).toContain(key.toLowerCase().slice(0, 9));
    if (operation === 'commit') {
      git(repo, 'config', 'commit.gpgSign', 'true');
      await writeFile(join(repo, 'a.txt'), 'x\n');
      await expect(changes.commit(repo, await seen(repo))).rejects.toThrow('own Git configuration');
    } else {
      const request = { branch: 'main', commit: head!, remote: 'origin' };
      await expect(
        changes.push(repo, { ...request, address: remotes[0]!.address! }),
      ).rejects.toThrow('own Git configuration');
    }
    expect(await planted.sprung()).toBe(false);
  });

  it('finds them in a file the configuration includes', async () => {
    const { repo, changes, trap } = at;
    const planted = await trap('planted');
    await writeFile(join(repo, 'extra'), `[core]\n sshCommand = ${planted.program}\n`);
    git(repo, 'config', 'include.path', '../extra');
    expect((await changes.status(repo)).refused.push).toContain('core.sshcommand');
  });

  it('does not look into a repository inside the checkout', async () => {
    const { repo, changes, seen, trap } = at;
    const planted = await trap('planted');
    const inner = join(repo, 'inner');
    await mkdir(inner);
    git(inner, 'init', '-q');
    await writeFile(join(inner, 'x'), 'x');
    git(inner, 'add', '-A');
    git(inner, 'commit', '-qm', 'inner');
    git(repo, 'add', 'inner');
    git(repo, 'commit', '-qm', 'with inner');
    git(inner, 'config', 'core.fsmonitor', planted.program);
    git(inner, 'config', 'filter.x.clean', planted.program);
    await writeFile(join(inner, '.gitattributes'), '* filter=x\n');
    await writeFile(join(inner, 'x'), 'y');
    await writeFile(join(repo, 'a.txt'), 'changed\n');
    await changes.commit(repo, await seen(repo));
    expect(await planted.sprung()).toBe(false);
  });
});
