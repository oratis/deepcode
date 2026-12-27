#!/usr/bin/env node
// How long DeepCode itself takes: the start, what it adds to every turn and
// tool call, and what a long session costs. The model is a server on this
// machine that answers at once, so nothing of a provider is in the numbers.
//
//   pnpm measure:runtime [report.json] [--turns 120]
//
// Needs the bundle of apps/vscode, as `pnpm release:check` leaves it.

import { readdir, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { openHarness } from './app-server-harness.mjs';

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { turns: { type: 'string', default: '120' } },
});
const turns = Number(values.turns);
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const bundle = join(root, 'apps/vscode/dist/app-server.cjs');

/**
 * A long session must not cost more per turn than a new one. Before the journal
 * was compact, the 20th turn took twice as long as the first, and 120 turns more
 * than six minutes.
 */
const GROWTH = 3;

const round = (ms) => Math.round(ms * 10) / 10;
const at = (sorted, share) =>
  sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))];
const spread = (list) => {
  const sorted = [...list].sort((a, b) => a - b);
  return { p50: round(at(sorted, 0.5)), p95: round(at(sorted, 0.95)) };
};
const timed = async (run) => {
  const begun = performance.now();
  const result = await run();
  return { result, ms: round(performance.now() - begun) };
};

const report = { platform: `${process.platform}-${process.arch}`, node: process.version, turns };
const harness = await openHarness('measure');
try {
  // The first one after a build also reads the file from the disk.
  const starts = [];
  for (let n = 0; n < 6; n++) {
    const server = harness.start(bundle);
    await server.request('initialize');
    starts.push(performance.now() - server.begun);
    await server.close();
  }
  report.start = { firstMs: round(starts[0]), again: spread(starts.slice(1)) };

  const server = harness.start(bundle);
  await server.request('initialize');
  report.memory = { idleMb: server.megabytes() };
  const { id: threadId } = await server.request('thread/start', { cwd: harness.workspace });
  const samples = [];
  for (let n = 0; n < turns; n++) {
    const first = harness.requests.length;
    const begun = performance.now();
    const end = await server.turn(threadId, `Question ${n}: what do the notes say?`);
    const [call, answer] = harness.requests.slice(first);
    samples.push({
      // From the user's message until the model has it.
      beforeModelMs: call.at - begun,
      // From the model's wish until it has the result.
      toolMs: answer.at - call.answered,
      // From the model's last word until the turn is over and stored.
      settleMs: end - answer.answered,
      allMs: end - begun,
    });
  }
  const part = (list) =>
    Object.fromEntries(
      Object.keys(list[0]).map((key) => [key, spread(list.map((one) => one[key]))]),
    );
  report.turn = { first20: part(samples.slice(0, 20)), last20: part(samples.slice(-20)) };
  report.memory.afterMb = server.megabytes();
  await server.close();

  const session = join(harness.data, 'sessions-v2', threadId);
  const journal = (await readdir(session)).find((file) => file.startsWith('journal-'));
  report.session = { journalBytes: (await stat(join(session, journal))).size };

  const again = harness.start(bundle);
  await again.request('initialize');
  report.session.listMs = (await timed(() => again.request('thread/list'))).ms;
  const resumed = await timed(() => again.request('thread/resume', { threadId }));
  if (resumed.result.turns.length !== turns) throw new Error('Turns are missing after a restart');
  report.session.resumeMs = resumed.ms;
  report.memory.resumedMb = again.megabytes();
  await again.close();

  const { first20, last20 } = report.turn;
  if (last20.allMs.p50 > GROWTH * first20.allMs.p50)
    throw new Error(
      `Turn ${turns} takes ${last20.allMs.p50} ms, and the first ones took ${first20.allMs.p50} ms`,
    );
} finally {
  await harness.close();
  const text = JSON.stringify(report, null, 2) + '\n';
  if (positionals[0]) await writeFile(resolve(positionals[0]), text);
  process.stdout.write(text);
}
