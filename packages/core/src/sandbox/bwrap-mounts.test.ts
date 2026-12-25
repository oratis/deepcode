// What denyRead and denyWrite add to the bwrap arguments, on any platform.
// Whether it holds against a command is tested in bwrap-integration.test.ts,
// which needs bwrap itself.

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SandboxConfig } from '../config/types.js';
import { addDenyWrite, denial, denyReadArgs, type Denial } from './bwrap-mounts.js';
import { buildLinuxBwrapArgs } from './profile.js';

let base: string;
let work: string;
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'dc-mounts-')));
  work = join(base, 'work');
  mkdirSync(join(work, 'a/b'), { recursive: true });
  mkdirSync(join(base, 'other'));
  writeFileSync(join(work, 'a/b/file'), 'x');
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

/** The mounts after the workspace's own, as `flag path`, in order. */
function mounts(filesystem: SandboxConfig['filesystem'], extra: SandboxConfig = {}): string[] {
  const args = buildLinuxBwrapArgs({ enabled: true, filesystem, ...extra }, work);
  const out: string[] = [];
  for (let i = args.lastIndexOf('/tmp') + 1; args[i] !== '--unshare-pid'; i++) {
    const flag = args[i]!;
    if (flag.includes('bind')) out.push(`${flag} ${args[i + 2]!.replace(base, '')}`);
    else if (flag === '--tmpfs' || flag === '--remount-ro')
      out.push(`${flag} ${args[i + 1]!.replace(base, '')}`);
  }
  return out.slice(out.findIndex((mount) => / \/work$/.test(mount)) + 1);
}

describe('denyWrite', () => {
  it('pins the directories above the path, parents first', () => {
    expect(mounts({ denyWrite: ['a/b/file'] })).toEqual([
      '--bind-try /work/a',
      '--bind-try /work/a/b',
      '--ro-bind /work/a/b/file',
    ]);
  });

  it('leaves no writable pin inside something read-only', () => {
    expect(mounts({ denyWrite: ['a', 'a/b/file'] })).toEqual([
      '--ro-bind /work/a',
      '--ro-bind /work/a/b/file',
    ]);
  });

  it('mounts nothing for a path the command could not write anyway', () => {
    // A read-only bind would have made these readable.
    const denyWrite = [join(base, 'other'), '/etc/passwd', '~/.ssh'];
    expect(mounts({ denyWrite })).toEqual([]);
  });

  it('creates what is missing, but only where a command could', () => {
    const missing = join(base, 'other/missing');
    mounts({ denyWrite: ['new/.env', 'hooks/', missing] });
    expect(statSync(join(work, 'new/.env')).size).toBe(0);
    expect(readdirSync(join(work, 'hooks'))).toEqual([]);
    expect(existsSync(missing)).toBe(false);
  });

  it('creates nothing in read-only mode', () => {
    expect(mounts({ denyWrite: ['new/.env'] }, { mode: 'read-only' })).toEqual([]);
    expect(existsSync(join(work, 'new'))).toBe(false);
  });

  it('falls back to what does exist if the path cannot', () => {
    expect(mounts({ denyWrite: ['a/b/file/below'] }).at(-1)).toBe('--ro-bind /work/a/b/file');
  });

  it('protects the target of a dangling link', () => {
    symlinkSync('a/later', join(work, 'link'));
    expect(mounts({ denyWrite: ['link'] }).at(-1)).toBe('--ro-bind /work/a/later');
  });
});

describe('Git control files', () => {
  it('are read-only under every name they are mounted by', () => {
    for (const path of ['hooks', 'config', 'config.worktree', 'HEAD'])
      if (path === 'hooks') mkdirSync(join(work, '.git/hooks'), { recursive: true });
      else writeFileSync(join(work, '.git', path), '');
    symlinkSync(base, join(base, 'alias'));
    const args = mounts({ allowWrite: [join(base, 'alias')] });
    for (const name of ['/work/.git', '/alias/work/.git'])
      expect(args).toEqual(
        expect.arrayContaining([
          `--bind-try ${name}`,
          `--ro-bind-try ${name}/config`,
          `--ro-bind-try ${name}/hooks`,
        ]),
      );
  });

  it('include the .git file of a linked worktree', () => {
    writeFileSync(join(work, '.git'), 'gitdir: /elsewhere\n');
    symlinkSync(base, join(base, 'alias'));
    const args = mounts({ allowWrite: [join(base, 'alias')] });
    for (const name of ['/work', '/alias/work'])
      expect(args).toContain(`--ro-bind-try ${name}/.git`);
  });
});

describe('denyRead', () => {
  it('comes after every bind, and mounts nothing inside what it hides', () => {
    expect(mounts({ denyRead: ['a/b/file', 'a/b'], denyWrite: ['a/b/file'] })).toEqual([
      '--bind-try /work/a',
      '--bind-try /work/a/b',
      '--ro-bind /work/a/b/file',
      '--tmpfs /work/a/b',
      '--remount-ro /work/a/b',
    ]);
  });

  it('applies in read-only mode, where nothing needs pinning', () => {
    const args = mounts({ denyRead: ['a/b/file'] }, { mode: 'read-only' });
    expect(args).toEqual(['--ro-bind /work/a/b/file']);
  });

  it('hides every root inside the denied directory', () => {
    const other = join(base, 'other');
    expect(mounts({ allowRead: [other], denyRead: [base] })).toEqual([
      '--tmpfs /other',
      '--remount-ro /other',
      '--tmpfs /work',
      '--remount-ro /work',
    ]);
  });

  it('hides the target of a link, under each name it is mounted by', () => {
    const alias = join(base, 'alias');
    symlinkSync(work, alias);
    const args = mounts({ allowWrite: [alias], denyRead: [join(dirname(alias), 'alias/a')] });
    expect(args).toContain('--tmpfs /work/a');
    expect(args).toContain('--tmpfs /alias/a');
  });

  it('leaves paths alone that the command cannot see or that do not exist', () => {
    expect(mounts({ denyRead: [join(base, 'other'), 'missing'] })).toEqual([]);
    expect(existsSync(join(work, 'missing'))).toBe(false);
  });
});

describe('a folder that cannot be entered', () => {
  const locked = (folder: string, check: () => void): void => {
    chmodSync(folder, 0);
    try {
      check();
    } finally {
      chmodSync(folder, 0o755);
    }
  };

  it.skipIf(process.getuid?.() === 0)('is refused where a command could reopen it', () => {
    symlinkSync('a/b/file', join(work, 'link'));
    locked(join(work, 'a'), () => {
      for (const entry of ['a/b/file', 'a/b', 'a/b/missing', 'link'])
        for (const filesystem of [{ denyRead: [entry] }, { denyWrite: [entry] }])
          expect(() => mounts(filesystem), entry).toThrow(/EACCES.*'.*\/work\/a' can't be entered/);
    });
  });

  it.skipIf(process.getuid?.() === 0)('is left alone where no command can write', () => {
    const other = join(base, 'other');
    writeFileSync(join(other, 'file'), 'x');
    locked(other, () => {
      const deny = { denyRead: [join(other, 'file')], denyWrite: [join(other, 'file')] };
      expect(mounts(deny)).toEqual([]);
      expect(mounts({ ...deny, allowRead: [other] })).toEqual([]);
    });
    locked(join(work, 'a'), () => {
      expect(mounts({ denyRead: ['a/b/file'] }, { mode: 'read-only' })).toEqual([]);
    });
  });

  it.skipIf(process.getuid?.() === 0)('is still refused if it opens again too soon', () => {
    // The link was not followed, so the entry can't be trusted any more.
    symlinkSync(join(base, 'other'), join(work, 'a/link'));
    let denied!: Denial;
    locked(join(work, 'a'), () => {
      denied = denial('a/link/file', (entry) => join(work, entry));
    });
    expect(() => denyReadArgs(new Map(), [denied], [work], [work])).toThrow(/EACCES/);
    expect(() => addDenyWrite(new Map(), [denied], [work])).toThrow(/EACCES/);
  });

  it('can itself be denied', () => {
    locked(join(work, 'a'), () => {
      expect(mounts({ denyRead: ['a'] })).toEqual(['--tmpfs /work/a', '--remount-ro /work/a']);
    });
  });
});
