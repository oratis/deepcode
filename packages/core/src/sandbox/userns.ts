// Keeps a command in the Linux sandbox from creating a user namespace.
//
// The limits are mounts, and a mount only holds where it exists. In a namespace
// of its own a command can mount a view of the system without them, step back
// into the workspace through a descriptor it opened before, and rename what was
// protected there. Making namespaces takes a user namespace, so that is refused.

//
// bwrap's own --disable-userns does that too, but only since 0.8, and slirp4netns
// can't reach the network of a command started with it.

import { mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let descriptor: number | undefined;

/** How to start bwrap with `args` and the filter. */
export function bwrapCommand(args: string[]): { command: string; args: string[] } {
  const filter = usernsFilter();
  if (!filter) return { command: 'bwrap', args };
  // bwrap takes a descriptor, and whoever spawns this passes none. A file would do,
  // but a command that is still running might be able to change it. So this process
  // keeps one open that no longer has a name, from before the first command.
  descriptor ??= openUnnamed(filter);
  return {
    command: '/bin/sh',
    args: [
      '-c',
      'exec bwrap --seccomp 9 "$@" 9<"$0"',
      `/proc/${process.pid}/fd/${descriptor}`,
      ...args,
    ],
  };
}

function openUnnamed(content: Buffer): number {
  const dir = mkdtempSync(join(tmpdir(), 'dc-seccomp-'));
  try {
    writeFileSync(join(dir, 'filter'), content, { mode: 0o400 });
    return openSync(join(dir, 'filter'), 'r');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Per architecture: the audit number, and the calls that create a namespace.
// A 64-bit kernel also runs programs of the 32-bit one, with other numbers.
const ARCHITECTURES: Partial<Record<string, [arch: number, clone: number, unshare: number][]>> = {
  x64: [
    [0xc000003e, 56, 272],
    [0x40000003, 120, 310],
  ],
  arm64: [
    [0xc00000b7, 220, 97],
    [0x40000028, 120, 337],
  ],
};
const CLONE3 = 435;
const CLONE_NEWUSER = 0x10000000;
const EPERM = 1;
const ENOSYS = 38;

const LOAD = 0x20;
const AND = 0x54;
const JUMP_IF_EQUAL = 0x15;
const JUMP_IF_SET = 0x45;
const RETURN = 0x06;
const ALLOW = 0x7fff0000;
const FAIL_WITH = 0x00050000;

/** A seccomp program for `bwrap --seccomp`, or undefined on other processors. */
export function usernsFilter(arch: string = process.arch): Buffer | undefined {
  const known = ARCHITECTURES[arch];
  if (!known) return undefined;
  type Step = [code: number, value: number, ifTrue?: number, ifFalse?: number];
  // Jumps count the steps to skip.
  const checks = known.map(([, clone, unshare]): Step[] => [
    [LOAD, 0], // The number of the call,
    [AND, 0xbfffffff], // without the bit that marks x32.
    [JUMP_IF_EQUAL, CLONE3, 6],
    [JUMP_IF_EQUAL, clone, 1],
    [JUMP_IF_EQUAL, unshare, 0, 2],
    [LOAD, 16], // Its first argument: the flags.
    [JUMP_IF_SET, CLONE_NEWUSER, 1],
    [RETURN, ALLOW],
    [RETURN, FAIL_WITH | EPERM],
    // Its flags are out of reach for a filter. libc then falls back to clone.
    [RETURN, FAIL_WITH | ENOSYS],
  ]);
  const steps: Step[] = [
    [LOAD, 4], // The architecture.
    ...known.map(([audit], i): Step => [
      JUMP_IF_EQUAL,
      audit,
      known.length - i + i * checks[0]!.length,
    ]),
    [RETURN, FAIL_WITH | ENOSYS],
    ...checks.flat(),
  ];
  const program = Buffer.alloc(steps.length * 8);
  steps.forEach(([code, value, ifTrue = 0, ifFalse = 0], i) => {
    program.writeUInt16LE(code, i * 8);
    program.writeUInt8(ifTrue, i * 8 + 2);
    program.writeUInt8(ifFalse, i * 8 + 3);
    program.writeUInt32LE(value >>> 0, i * 8 + 4);
  });
  return program;
}
