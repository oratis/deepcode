import {
  chmod,
  link,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { captureSnapshot } from '../sessions/snapshots.js';
import { git } from './fixture.test-util.js';
import { records, type Records } from './records.test-util.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let r: Records;
beforeEach(async () => {
  r = await records();
});
afterEach(() => r.remove());

const exists = (path: string) =>
  lstat(join(r.repo, path)).then(
    () => true,
    () => false,
  );

describe('undoing a command', () => {
  it('puts back exactly the files it touched, and can be undone itself', async () => {
    await r.write('mine.txt', 'mine\n');
    await symlink('b.txt', join(r.repo, 'link'));
    const { id } = await r.command(async () => {
      await r.write('a.txt', 'changed\n');
      await unlink(join(r.repo, 'mine.txt'));
      await r.write('new/file.txt', 'new\n');
      await chmod(join(r.repo, 'b.txt'), 0o755);
      await unlink(join(r.repo, 'link'));
      await symlink('a.txt', join(r.repo, 'link'));
    });
    await r.write('later.txt', 'by the user, later\n');
    const head = git(r.repo, 'rev-parse', 'HEAD');

    const plan = await r.plan({ change: id });
    expect(plan.files).toEqual([
      { path: 'a.txt', action: 'restore' },
      { path: 'b.txt', action: 'restore' },
      { path: 'link', action: 'restore' },
      { path: 'mine.txt', action: 'recreate' },
      { path: 'new/file.txt', action: 'delete' },
    ]);
    const result = await plan.apply();
    expect(await r.read('a.txt')).toBe('one\ntwo\n');
    expect(await r.read('mine.txt')).toBe('mine\n');
    expect(await exists('new/file.txt')).toBe(false);
    expect((await stat(join(r.repo, 'b.txt'))).mode & 0o111).toBe(0);
    expect(await readlink(join(r.repo, 'link'))).toBe('b.txt');
    expect(await r.read('later.txt')).toBe('by the user, later\n');
    expect(git(r.repo, 'rev-parse', 'HEAD')).toBe(head);
    // Nothing is left over from writing.
    expect((await readdir(r.repo)).filter((name) => name.startsWith('.deepcode'))).toEqual([]);

    // Undoing it twice does nothing.
    expect((await r.plan({ change: id })).files).toEqual([]);

    await (await r.plan({ change: result.change })).apply();
    expect(await r.read('a.txt')).toBe('changed\n');
    expect(await exists('mine.txt')).toBe(false);
    expect(await r.read('new/file.txt')).toBe('new\n');
    expect((await stat(join(r.repo, 'b.txt'))).mode & 0o100).toBe(0o100);
  });

  it('says what it can not undo', async () => {
    await r.command(async () => {
      await r.write('a.txt', 'committed\n');
      git(r.repo, 'commit', '-qam', 'by the command');
    });
    const plain = join(r.root, 'plain');
    await mkdir(plain);
    await r.command(() => undefined, 'turn-1', plain);
    const plan = await r.plan({ turns: ['turn-1'] });
    expect(plan).toMatchObject({
      moved: true,
      gaps: ['this folder is not in a Git repository'],
      files: [{ path: 'a.txt', action: 'restore' }],
    });
  });
});

describe('which changes are undone', () => {
  beforeEach(async () => {
    await r.edit('a.txt', 'turn 1\n', 'turn-1');
    await r.command(() => r.write('b.txt', 'turn 1\n'), 'turn-1');
    await r.edit('a.txt', 'turn 2\n', 'turn-2');
    await r.command(() => r.write('c.txt', 'turn 2\n'), 'turn-2');
    await r.edit('d.txt', 'turn 3\n', 'turn-3');
  });

  it('one turn', async () => {
    await (await r.plan({ turns: ['turn-2'] })).apply();
    expect(await r.read('a.txt')).toBe('turn 1\n');
    expect(await r.read('b.txt')).toBe('turn 1\n');
    expect(await exists('c.txt')).toBe(false);
    expect(await r.read('d.txt')).toBe('turn 3\n');
  });

  it('everything since a point, over several changes to one file', async () => {
    const [first] = await r.manager.snapshots(r.sessionId);
    const plan = await r.plan({ since: first!.seq });
    const { seq } = await plan.apply();
    expect(await r.read('a.txt')).toBe('one\ntwo\n');
    expect(await r.read('b.txt')).toBe('b\n');
    expect(await exists('c.txt')).toBe(false);
    expect(await exists('d.txt')).toBe(false);
    // The rollback is part of what happened since, and changes nothing about it.
    expect((await r.plan({ since: first!.seq })).files).toEqual([]);
    await (await r.plan({ since: seq })).apply();
    expect(await r.read('a.txt')).toBe('turn 2\n');
    expect(await r.read('d.txt')).toBe('turn 3\n');
  });

  it('one file only', async () => {
    const [first] = await r.manager.snapshots(r.sessionId);
    await (await r.plan({ since: first!.seq }, 'a.txt')).apply();
    expect(await r.read('a.txt')).toBe('one\ntwo\n');
    expect(await r.read('b.txt')).toBe('turn 1\n');
  });

  it('an earlier turn, except for what a later one built on', async () => {
    const plan = await r.plan({ turns: ['turn-1'] });
    expect(plan.files).toEqual([
      { path: 'a.txt', action: 'restore', conflict: 'DeepCode changed it again later' },
      { path: 'b.txt', action: 'restore' },
    ]);
    await expect(plan.apply()).rejects.toThrow('a.txt: DeepCode changed it again later');
    expect(await r.read('b.txt')).toBe('turn 1\n');
    await plan.apply({ skipConflicts: true });
    expect(await r.read('a.txt')).toBe('turn 2\n');
    expect(await r.read('b.txt')).toBe('b\n');
  });

  it('knows the order of the turns', async () => {
    await r.manager.record(r.sessionId, [
      { type: 'turn.started', turnId: 'turn-1', payload: {} },
      { type: 'turn.started', turnId: 'turn-2', payload: {} },
    ]);
    expect(await r.manager.turns(r.sessionId)).toEqual(['turn-1', 'turn-2']);
  });
});

describe('work that is not ours', () => {
  const since = async () => {
    const [first] = await r.manager.snapshots(r.sessionId);
    return r.plan({ since: first!.seq });
  };

  it.each([
    ['an edit', () => r.write('a.txt', 'by the user\n')],
    ['a deletion', () => unlink(join(r.repo, 'a.txt'))],
    ['a permission', () => chmod(join(r.repo, 'a.txt'), 0o755)],
    [
      'a link in its place',
      async () => {
        await rename(join(r.repo, 'a.txt'), join(r.repo, 'moved.txt'));
        await symlink('moved.txt', join(r.repo, 'a.txt'));
      },
    ],
    [
      'a folder in its place',
      async () => {
        await unlink(join(r.repo, 'a.txt'));
        await r.write('a.txt/file', '');
      },
    ],
  ])('is not overwritten: %s after the change', async (_, work) => {
    await r.edit('a.txt', 'by DeepCode\n');
    await work();
    const plan = await since();
    expect(plan.files).toEqual([expect.objectContaining({ conflict: expect.any(String) })]);
    await expect(plan.apply()).rejects.toThrow('a.txt');
    await expect(plan.apply({ skipConflicts: true })).rejects.toThrow('nothing to put back');
  });

  it('is not overwritten if it came between two changes', async () => {
    await r.edit('a.txt', 'by DeepCode\n');
    await r.write('a.txt', 'by DeepCode\nby the user\n');
    await r.edit('a.txt', 'by DeepCode again\nby the user\n');
    expect((await since()).files).toEqual([
      { path: 'a.txt', action: 'restore', conflict: 'something else changed it in between' },
    ]);
  });

  it('is not overwritten if it comes after the plan', async () => {
    await r.edit('a.txt', 'by DeepCode\n');
    await r.edit('b.txt', 'by DeepCode\n');
    const plan = await since();
    await r.write('b.txt', 'by the user\n');
    await expect(plan.apply()).rejects.toThrow('b.txt: it has changed since');
    // Not even the file before it.
    expect(await r.read('a.txt')).toBe('by DeepCode\n');
  });

  it('is not overwritten if it comes while files are put back', async () => {
    await r.edit('a.txt', 'by DeepCode\n');
    await r.edit('dir/b.txt', 'by DeepCode\n');
    await r.edit('dir/c.txt', 'by DeepCode\n');
    const plan = await since();
    let seen = 0;
    const authorize = async () => {
      // After the first look at all files, and before the first is written.
      if (++seen === 3) setImmediate(() => void r.write('dir/c.txt', 'by the user\n'));
    };
    const outcome = await plan.apply({ authorize }).then(
      () => 'done',
      () => 'refused',
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    // Whichever came first, the user's text is there, and nothing is half done.
    expect(await r.read('dir/c.txt')).toBe('by the user\n');
    expect(await r.read('a.txt')).toBe(outcome === 'done' ? 'one\ntwo\n' : 'by DeepCode\n');
  });

  it('may have been done by a command that ran at the same time', async () => {
    const one = r.command(async () => {
      await new Promise((resolve) => setTimeout(resolve, 600));
      await r.write('a.txt', 'by one of them\n');
    }, 'turn-1');
    await new Promise((resolve) => setTimeout(resolve, 200));
    const other = r.command(() => new Promise((resolve) => setTimeout(resolve, 900)), 'turn-2');
    await Promise.all([one, other]);
    expect((await r.plan({ turns: ['turn-1'] })).files).toEqual([
      expect.objectContaining({ conflict: expect.stringContaining('at the same time') }),
    ]);
  });

  it('is recorded for a background task too, whether or not a turn is running', async () => {
    // `/background` in the CLI works outside of any turn, for the session of the last one.
    let end = () => {};
    const running = new Promise<void>((resolve) => (end = resolve));
    const turn = r.manager.withWriter(r.sessionId, () => running);
    await new Promise((resolve) => setTimeout(resolve, 200));
    try {
      const edit = await r.edit('a.txt', 'by the task\n');
      const command = await r.command(() => r.write('new.txt', 'by the task\n'));
      expect([edit.paths, command.paths]).toEqual([['a.txt'], ['new.txt']]);
    } finally {
      end();
      await turn;
    }
    expect((await r.plan({ turns: ['turn-1'] })).files).toHaveLength(2);
  });

  it('is told apart from an edit during a command', async () => {
    const change = await r.command(async () => {
      await r.write('b.txt', 'by the command\n');
      await r.edit('a.txt', 'by an edit\n', 'turn-2');
    }, 'turn-1');
    expect(Object.keys(await r.recorded(change))).toEqual(['b.txt']);
    expect((await r.plan({ turns: ['turn-2'] })).files).toEqual([
      { path: 'a.txt', action: 'restore' },
    ]);
  });

  it('is told apart from a rollback during a command', async () => {
    await r.edit('a.txt', 'by an edit\n', 'turn-1');
    await r.command(async () => {
      await (await r.plan({ turns: ['turn-1'] })).apply();
      await r.write('b.txt', 'by the command\n');
    }, 'turn-2');
    const { files } = await r.plan({ turns: ['turn-2'] });
    expect(files).toEqual([{ path: 'b.txt', action: 'restore' }]);
  });
});

describe('writing files back', () => {
  it('stops at a folder that became a link out of the workspace', async () => {
    const outside = join(r.root, 'outside');
    await mkdir(outside);
    await r.write('dir/key', 'old\n');
    const { id } = await r.command(() => rm(join(r.repo, 'dir'), { recursive: true }));
    await symlink(outside, join(r.repo, 'dir'));
    const plan = await r.plan({ change: id });
    // The path now leads elsewhere, and that is where the plan sees it.
    expect(plan.files).toEqual([
      expect.objectContaining({ conflict: 'it is outside this folder' }),
    ]);
    await expect(plan.apply({ skipConflicts: true })).rejects.toThrow();
    expect(await readdir(outside)).toEqual([]);
  });

  it('stops if that happens after the plan was made', async () => {
    const outside = join(r.root, 'outside');
    await mkdir(outside);
    await r.write('dir/key', 'old\n');
    const { id } = await r.command(() => rm(join(r.repo, 'dir'), { recursive: true }));
    const plan = await r.plan({ change: id });
    await symlink(outside, join(r.repo, 'dir'));
    await expect(plan.apply()).rejects.toThrow('dir is not a folder any more');
    expect(await readdir(outside)).toEqual([]);
  });

  it('leaves files alone that have a second name', async () => {
    const outside = join(r.root, 'outside.txt');
    await writeFile(outside, 'before\n');
    await link(outside, join(r.repo, 'linked.txt'));
    await r.edit('linked.txt', 'after\n');
    const plan = await r.plan({ turns: ['turn-1'] });
    await expect(plan.apply()).rejects.toThrow('hard-linked');
    expect(await readFile(outside, 'utf8')).toBe('after\n');
  });

  it('puts back nothing if one file is refused', async () => {
    await r.edit('a.txt', 'by DeepCode\n');
    await r.edit('b.txt', 'by DeepCode\n');
    const plan = await r.plan({ turns: ['turn-1'] });
    const authorize = async (path: string) => {
      if (path.endsWith('b.txt')) throw new Error('not that one');
    };
    await expect(plan.apply({ authorize })).rejects.toThrow('not that one');
    expect(await r.read('a.txt')).toBe('by DeepCode\n');
  });

  it('notices damaged content before it writes any', async () => {
    await r.edit('a.txt', 'by DeepCode\n');
    const [before] = await r.manager.snapshots(r.sessionId);
    await writeFile(before!.blobPath, 'ONE\ntwo\n');
    await expect(r.plan({ turns: ['turn-1'] })).rejects.toThrow('integrity check failed');
  });

  it('keeps going after a damaged line in the list of snapshots', async () => {
    await r.edit('a.txt', 'first\n');
    const directory = await r.manager.snapshotsDirectory(r.sessionId);
    await writeFile(join(directory, 'manifest.jsonl'), '{"seq": 3, "fileP', { flag: 'a' });
    await r.edit('a.txt', 'second\n');
    const snapshots = await r.manager.snapshots(r.sessionId);
    expect(snapshots.map(({ seq }) => seq)).toEqual([1, 2, 3, 4]);
    await (await r.plan({ since: 1 })).apply();
    expect(await r.read('a.txt')).toBe('one\ntwo\n');
  });

  it('puts back edits that an older version recorded', async () => {
    const args = {
      ...{ sessionsRoot: r.manager.resourceRoot, sessionId: r.sessionId, cwd: r.repo },
      ...{ filePath: join(r.repo, 'a.txt'), turnId: 'turn-1' },
    };
    await captureSnapshot({ ...args, reason: 'pre-Edit', seq: 1 });
    await r.write('a.txt', 'edited\n');
    await captureSnapshot({ ...args, reason: 'post-Edit', seq: 2 });
    await (await r.plan({ seq: 1 })).apply();
    expect(await r.read('a.txt')).toBe('one\ntwo\n');
  });
});
