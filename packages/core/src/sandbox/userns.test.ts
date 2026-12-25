// Runs the seccomp program in a small interpreter, for every processor. That it
// stops a real command is tested in bwrap-integration.test.ts, on one of them.

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { bwrapCommand, usernsFilter } from './userns.js';

/** What the kernel does with a call: `allow`, or the number of the error. */
function verdict(program: Buffer, arch: number, call: number, flags = 0): 'allow' | number {
  const data = new Map([
    [0, call],
    [4, arch],
    [16, flags],
  ]);
  let value = 0;
  for (let pc = 0; pc < program.length / 8; pc++) {
    const code = program.readUInt16LE(pc * 8);
    const k = program.readUInt32LE(pc * 8 + 4);
    const jump = (taken: boolean): number => program.readUInt8(pc * 8 + (taken ? 2 : 3));
    if (code === 0x20) value = data.get(k)!;
    else if (code === 0x54) value = (value & k) >>> 0;
    else if (code === 0x15) pc += jump(value === k);
    else if (code === 0x45) pc += jump((value & k) !== 0);
    else if (code === 0x06) return k === 0x7fff0000 ? 'allow' : k & 0xffff;
    else throw new Error(`unknown instruction ${code}`);
  }
  throw new Error('ran off the end');
}

const NEWUSER = 0x10000000;
const THREAD = 0x3d0f00;
const [EPERM, ENOSYS] = [1, 38];

describe('usernsFilter', () => {
  // The numbers are from the kernel's system call tables.
  it.each([
    ['x64', 'x86_64', 0xc000003e, { clone: 56, unshare: 272, getpid: 39 }],
    ['x64', 'x32', 0xc000003e, { clone: 0x40000038, unshare: 0x40000110, getpid: 0x40000027 }],
    ['x64', 'i386', 0x40000003, { clone: 120, unshare: 310, getpid: 20 }],
    ['arm64', 'aarch64', 0xc00000b7, { clone: 220, unshare: 97, getpid: 172 }],
    ['arm64', 'arm', 0x40000028, { clone: 120, unshare: 337, getpid: 20 }],
  ])('on %s, refuses only new user namespaces to %s programs', (processor, _name, arch, calls) => {
    const run = (call: number, flags?: number) =>
      verdict(usernsFilter(processor)!, arch, call, flags);
    expect(run(calls.unshare, NEWUSER)).toBe(EPERM);
    expect(run(calls.clone, NEWUSER | 17)).toBe(EPERM);
    expect(run((calls.clone & 0x40000000) | 435)).toBe(ENOSYS);
    expect(run(calls.clone, THREAD)).toBe('allow');
    expect(run(calls.unshare, 0x200)).toBe('allow');
    expect(run(calls.getpid, NEWUSER)).toBe('allow');
  });

  it('refuses every call in the numbering of a processor it does not know', () => {
    expect(verdict(usernsFilter('x64')!, 0xc00000b7, 39)).toBe(ENOSYS);
  });

  it('has nothing for other processors', () => {
    expect(usernsFilter('s390x')).toBeUndefined();
  });
});

describe('bwrapCommand', () => {
  it.runIf(process.platform === 'linux')('hands over a file that has no name any more', () => {
    const { args } = bwrapCommand(['--version']);
    expect(readFileSync(args[2]!)).toEqual(usernsFilter());
    expect(args.slice(3)).toEqual(['--version']);
    // One for all commands, not one each.
    expect(bwrapCommand([]).args[2]).toBe(args[2]);
  });
});
