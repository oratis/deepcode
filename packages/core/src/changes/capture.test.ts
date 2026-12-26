import { spawnSync } from 'node:child_process';
import {
  chmod,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  unlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BUILTIN_TOOLS } from '../tools/registry.js';
import { git } from './fixture.test-util.js';
import { changeKind } from './recorder.js';
import { records, type Records } from './records.test-util.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let r: Records;
beforeEach(async () => {
  r = await records();
});
afterEach(() => r.remove());

describe('what a command changed', () => {
  it('is known file by file, whatever Git thinks of the file', async () => {
    await r.write('untracked.txt', 'mine\n');
    await r.write('b.txt', 'b, not committed\n');
    const change = await r.command(async () => {
      await r.write('a.txt', 'ONE\n');
      await r.write('b.txt', 'b, by the command\n');
      await r.write('untracked.txt', 'not mine\n');
      await r.write('new/deep/file.txt', 'new\n');
    });
    expect(await r.recorded(change)).toEqual({
      'a.txt': '"one\\ntwo\\n" -> "ONE\\n"',
      // What was there, not what was committed.
      'b.txt': '"b, not committed\\n" -> "b, by the command\\n"',
      'untracked.txt': '"mine\\n" -> "not mine\\n"',
      'new/deep/file.txt': 'absent -> "new\\n"',
    });
    expect(change.paths).toHaveLength(4);
    expect(change.unknown).toBeUndefined();
  });

  it('includes deleted files, links, programs and unusual names', async () => {
    await r.write('gone.txt', 'never committed\n');
    const names = ['with space', 'quote"and\\slash', 'line\nbreak', 'ünï', '-rf', ':(top)x'];
    for (const name of names) await r.write(name, 'old');
    const change = await r.command(async () => {
      await unlink(join(r.repo, 'a.txt'));
      await unlink(join(r.repo, 'gone.txt'));
      await chmod(join(r.repo, 'b.txt'), 0o755);
      await symlink('b.txt', join(r.repo, 'link'));
      for (const name of names) await r.write(name, 'new');
    });
    expect(await r.recorded(change)).toEqual({
      'a.txt': '"one\\ntwo\\n" -> absent',
      'gone.txt': '"never committed\\n" -> absent',
      'b.txt': '"b\\n" -> "b\\n"*',
      link: 'absent -> @"b.txt"',
      ...Object.fromEntries(names.map((name) => [name, '"old" -> "new"'])),
    });
  });

  it('leaves out what stayed the same, and what was already different', async () => {
    await r.write('b.txt', 'changed by the user\n');
    await r.write('untracked.txt', 'by the user\n');
    const change = await r.command(async () => {
      await r.write('a.txt', 'one\ntwo\n');
      await r.write('untracked.txt', 'by the user\n');
    });
    expect(change).toMatchObject({ paths: [] });
    expect(change.seq).toBeUndefined();
  });

  it('keeps binary content byte for byte', async () => {
    const before = Buffer.from([0, 255, 13, 10, 0, 128, 10]);
    await r.write('image', before);
    git(r.repo, 'add', 'image');
    git(r.repo, 'commit', '-qm', 'image');
    const change = await r.command(() => r.write('image', Buffer.from([1, 254, 13, 10])));
    const rows = (await r.manager.snapshots(r.sessionId)).filter((row) => row.change === change.id);
    expect(await readFile(rows[1]!.blobPath)).toEqual(before);
    expect(await readFile(rows[2]!.blobPath)).toEqual(Buffer.from([1, 254, 13, 10]));
  });

  it('is found even if the command hides it from Git', async () => {
    git(r.repo, 'config', 'core.trustctime', 'false');
    git(r.repo, 'config', 'core.checkStat', 'minimal');
    const path = join(r.repo, 'a.txt');
    const { atime, mtime } = await stat(path);
    const change = await r.command(async () => {
      await writeFile(path, 'ONE\ntwo\n');
      await utimes(path, atime, mtime);
    });
    expect(await r.recorded(change)).toEqual({ 'a.txt': '"one\\ntwo\\n" -> "ONE\\ntwo\\n"' });
  });

  it('leaves the index and the commits of the user alone', async () => {
    await r.write('b.txt', 'staged\n');
    git(r.repo, 'add', 'b.txt');
    await r.write('b.txt', 'staged, then changed\n');
    const index = join(r.repo, '.git/index');
    const before = await readFile(index);
    const refs = git(r.repo, 'for-each-ref');
    const objects = git(r.repo, 'count-objects', '-v');
    await r.command(() => r.write('a.txt', 'changed\n'));
    expect(await readFile(index)).toEqual(before);
    expect(git(r.repo, 'for-each-ref')).toBe(refs);
    expect(git(r.repo, 'count-objects', '-v')).toBe(objects);
    // Nor does it leave its copy of the index behind.
    const left = await readdir(join(r.manager.resourceRoot, r.sessionId, 'snapshots'));
    expect(left.filter((name) => name.startsWith('index-'))).toEqual([]);
  });

  it('survives a commit, an emptied stash and a cleanup by the same command', async () => {
    const change = await r.command(async () => {
      await r.write('a.txt', 'committed by the command\n');
      git(r.repo, 'commit', '-qam', 'by the command');
      git(r.repo, 'reflog', 'expire', '--expire=now', '--all');
      git(r.repo, 'gc', '-q', '--prune=now');
    });
    expect(await r.recorded(change)).toEqual({
      'a.txt': '"one\\ntwo\\n" -> "committed by the command\\n"',
    });
    const [row] = await r.manager.snapshots(r.sessionId);
    expect(row).toMatchObject({ kind: 'command', files: 1, moved: true });
  });

  it('works before the first commit and from a subfolder', async () => {
    const fresh = join(r.repo, 'fresh');
    await mkdir(join(fresh, 'sub'), { recursive: true });
    git(fresh, 'init', '-q');
    await writeFile(join(fresh, 'sub/x'), 'x');
    await writeFile(join(fresh, 'y'), 'y');
    const change = await r.command(
      async () => {
        await writeFile(join(fresh, 'sub/x'), 'X');
        // Outside the folder the session works in.
        await writeFile(join(fresh, 'y'), 'Y');
      },
      'turn-1',
      join(fresh, 'sub'),
    );
    expect(await r.recorded(change)).toEqual({ 'fresh/sub/x': '"x" -> "X"' });
  });
});

describe('what a command changed, if it can not be known', () => {
  it('says so where there is no Git, or Git looks away', async () => {
    const plain = join(r.root, 'plain');
    await mkdir(plain);
    expect(await r.command(() => undefined, 'turn-1', plain)).toMatchObject({
      paths: [],
      unknown: 'this folder is not in a Git repository',
    });
    await r.write('.gitignore', 'build/\n');
    const ignored = join(r.repo, 'build');
    await mkdir(ignored);
    await writeFile(join(ignored, 'x'), 'x');
    expect(await r.command(() => undefined, 'turn-1', ignored)).toMatchObject({
      unknown: 'Git ignores this folder',
    });
  });

  it('never takes a file for new that was there before', async () => {
    // Rolling the command back would delete it.
    await r.write('.gitignore', '.env\nsecrets/\n');
    await r.write('.env', 'KEY=1\n');
    await r.write('secrets/token', 't\n');
    await r.write('secrets/other', 'o\n');
    await r.write('inner/file.txt', 'in another repository\n');
    git(join(r.repo, 'inner'), 'init', '-q');
    await new Promise((resolve) => setTimeout(resolve, 80));
    const change = await r.command(async () => {
      await unlink(join(r.repo, '.gitignore'));
      await rm(join(r.repo, 'inner/.git'), { recursive: true });
      await writeFile(join(r.repo, 'secrets/token'), 'changed\n');
    });
    expect(await r.recorded(change)).toEqual({
      '.gitignore': '".env\\nsecrets/\\n" -> absent',
      'secrets/token': '(Git did not watch it until then) -> "changed\\n"',
    });
  });

  it('does not make up the old content of files that Git converts', async () => {
    await r.write(
      '.gitattributes',
      '*.lf text=auto\n*.enc filter=swap\n*.u16 working-tree-encoding=UTF-16\n',
    );
    git(r.repo, 'config', 'filter.swap.clean', 'tr ab ba');
    git(r.repo, 'config', 'filter.swap.smudge', 'tr ab ba');
    await r.write('x.lf', 'one\r\ntwo\r\n');
    await r.write('same-size.enc', 'aabb');
    await r.write('x.u16', Buffer.from('\ufeffhi\n', 'utf16le'));
    // Git looks again at files that are as new as its index.
    for (const name of ['x.lf', 'same-size.enc', 'x.u16'])
      await utimes(join(r.repo, name), 1_700_000_000, 1_700_000_000);
    git(r.repo, 'add', '-A');
    git(r.repo, 'commit', '-qm', 'converted');
    const change = await r.command(async () => {
      for (const name of ['x.lf', 'same-size.enc', 'x.u16']) await r.write(name, 'changed');
      // Without these, nothing would show that the files were converted.
      await unlink(join(r.repo, '.gitattributes'));
    });
    const recorded = await r.recorded(change);
    expect(recorded['x.lf']).toBe('(Git stores it in another form) -> "changed"');
    expect(recorded['same-size.enc']).toBe('(Git stores it in another form) -> "changed"');
    expect(recorded['x.u16']).toBe('(Git stores it in another form) -> "changed"');
  });

  it('gives up on a command that changes thousands of files', async () => {
    const change = await r.command(async () => {
      await mkdir(join(r.repo, 'many'));
      for (let at = 0; at < 2_001; at++) await writeFile(join(r.repo, 'many', `${at}`), '');
    });
    expect(change).toMatchObject({ paths: [], unknown: 'it changed more than 2000 files' });
  });

  it('notices large files without keeping them', async () => {
    const large = Buffer.alloc(16 * 1024 * 1024 + 1);
    await r.write('large', large);
    const change = await r.command(async () => {
      large[0] = 1;
      await r.write('large', large);
    });
    expect(await r.recorded(change)).toEqual({
      large: '(it is larger than 16 MB) -> (it is larger than 16 MB)',
    });
  });

  it('does not wait for a pipe, or follow a link out of the folder', async () => {
    const outside = join(r.root, 'outside');
    await mkdir(outside);
    await writeFile(join(outside, 'a.txt'), 'private\n');
    await r.write('dir/a.txt', 'a\n');
    git(r.repo, 'add', '-A');
    git(r.repo, 'commit', '-qm', 'dir');
    const change = await r.command(async () => {
      await unlink(join(r.repo, 'a.txt'));
      spawnSync('mkfifo', [join(r.repo, 'a.txt')]);
      await rm(join(r.repo, 'dir'), { recursive: true });
      await symlink(outside, join(r.repo, 'dir'));
    });
    expect(await r.recorded(change)).toEqual({
      'a.txt': '"one\\ntwo\\n" -> (it is not a regular file)',
      'dir/a.txt': '"a\\n" -> absent',
      dir: `absent -> @${JSON.stringify(outside)}`,
    });
  });

  it('does not wait for an index that is a pipe', async () => {
    const index = join(r.repo, '.git/index');
    await rename(index, `${index}.old`);
    spawnSync('mkfifo', [index]);
    expect(await r.command(() => undefined)).toMatchObject({
      unknown: "Git's index can't be read",
    });
  });

  it('notices that the repository was swapped', async () => {
    const change = await r.command(async () => {
      await rename(join(r.repo, '.git'), join(r.repo, '.git-old'));
      git(r.repo, 'init', '-q', '--separate-git-dir', join(r.root, 'elsewhere'));
    });
    expect(change.unknown).toBe('the folder belongs to another Git repository since');
  });
});

describe('looking at the folder', () => {
  it('runs no program that the repository names', async () => {
    const [monitor, filter, hook] = await Promise.all(['monitor', 'filter', 'hook'].map(r.trap));
    git(r.repo, 'config', 'core.fsmonitor', monitor!.program);
    git(r.repo, 'config', 'filter.x.clean', filter!.program);
    git(r.repo, 'config', 'filter.x.smudge', filter!.program);
    await r.write('.gitattributes', '* filter=x\n');
    await writeFile(join(r.repo, '.git/hooks/post-index-change'), await readFile(hook!.program));
    await chmod(join(r.repo, '.git/hooks/post-index-change'), 0o755);
    await r.command(() => r.write('a.txt', 'changed\n'));
    for (const trap of [monitor!, filter!, hook!]) expect(await trap.sprung()).toBe(false);
  });

  it('stays in the folder, wherever the repository says it is', async () => {
    const outside = join(r.root, 'outside');
    await mkdir(outside);
    await writeFile(join(outside, 'private'), 'private\n');
    git(r.repo, 'config', 'core.worktree', outside);
    expect(await r.command(() => undefined)).toMatchObject({
      unknown: 'the Git repository of this folder says it is somewhere else',
    });
  });

  it('counts for every tool except those known to change nothing', () => {
    const watched = BUILTIN_TOOLS.map(({ name }) => name).filter(
      (name) => changeKind(name) !== 'none',
    );
    expect(watched).toEqual(['Write', 'Edit', 'Bash', 'NotebookEdit', 'ShellRun']);
    expect(changeKind('mcp__files__write')).toBe('command');
    expect(changeKind('a_plugin_tool')).toBe('command');
  });
});
