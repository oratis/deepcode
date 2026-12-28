#!/usr/bin/env node
// Two versions of DeepCode after another on the same data, as when somebody
// updates, goes back, and updates again. Nothing may be missing at any point.
//
//   pnpm rehearse:upgrade [v0.6.1] [report.json]
//
// The other version is built from its tag, with the packages installed here.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { openHarness } from './app-server-harness.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { build } = createRequire(join(root, 'apps/server/package.json'))('esbuild');
const git = (...args) =>
  execFileSync('git', args, { cwd: root, maxBuffer: 256 * 1024 * 1024 })
    .toString()
    .trim();

const [tag = git('describe', '--tags', '--abbrev=0', '--match', 'v[0-9]*'), output] =
  process.argv.slice(2);
if (!/^v\d+\.\d+\.\d+$/.test(tag)) throw new Error(`Not a release: ${tag}`);

/** The app-server from the sources in `folder`, which has the layout of this repository. */
async function bundleOf(folder, outfile) {
  const modules = ['apps/server', 'packages/core', 'packages/kernel', 'packages/protocol'];
  await build({
    entryPoints: [join(folder, 'apps/server/src/editor-entry.ts')],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    logLevel: 'error',
    external: ['@anthropic-ai/claude-agent-sdk'],
    nodePaths: modules.map((name) => join(root, name, 'node_modules')),
    plugins: [
      {
        name: 'sources',
        setup: ({ onResolve }) =>
          // Not the compiled ones, which are always of this version.
          onResolve({ filter: /^@deepcode\// }, async ({ path }) => {
            const [, name, ...rest] = path.split('/');
            const own = join(folder, 'packages', name);
            const { exports } = JSON.parse(await readFile(join(own, 'package.json'), 'utf8'));
            const entry = exports[rest.length ? `./${rest.join('/')}` : '.'];
            const file = typeof entry === 'string' ? entry : entry.import;
            return { path: join(own, file.replace('/dist/', '/src/').replace(/\.js$/, '.ts')) };
          }),
      },
    ],
    define: {
      __DEEPCODE_SETTINGS_SCHEMA__: JSON.stringify(
        await readFile(join(folder, 'packages/core/schemas/settings.schema.json'), 'utf8'),
      ),
      'import.meta.url': 'undefined',
    },
  });
  return outfile;
}

/** Every file below a folder, by its path in there. */
async function filesIn(folder) {
  const entries = await readdir(folder, { recursive: true, withFileTypes: true });
  const paths = entries.filter((entry) => entry.isFile());
  return new Map(
    await Promise.all(
      paths.map(async ({ parentPath, name }) => {
        const path = join(parentPath, name);
        return [relative(folder, path).replaceAll('\\', '/'), await readFile(path)];
      }),
    ),
  );
}

const work = await mkdtemp(join(tmpdir(), 'deepcode-rehearsal-'));
const harness = await openHarness('upgrade');
const report = { status: 'failed', from: tag, to: git('rev-parse', '--short', 'HEAD'), steps: [] };
const step = (text) => report.steps.push(text);
try {
  const sources = join(work, 'sources');
  await mkdir(sources);
  const archive = join(work, 'sources.tar');
  git('archive', '--output', archive, tag, 'apps/server', 'packages');
  execFileSync('tar', ['-xf', archive, '-C', sources]);
  const before = await bundleOf(sources, join(work, 'before.cjs'));
  const now = await bundleOf(root, join(work, 'now.cjs'));

  const asked = [];
  /** Goes on with the session, and expects everything that was said before, in the model's request too. */
  async function goOn(version, bundle, { threadId, turns, long = false }) {
    const server = harness.start(bundle);
    await server.request('initialize');
    const id = threadId ?? (await server.request('thread/start', { cwd: harness.workspace })).id;
    // Those before 0.5.1 do not take this request from a pipe.
    if (threadId && !/^v0\.(?:[1-4]\.|5\.0)/.test(version)) {
      const { threads } = await server.request('thread/list');
      assert(
        threads.some((thread) => thread.id === id),
        `${version} does not list the session`,
      );
    }
    const words = async () => {
      const thread = await server.request('thread/resume', { threadId: id });
      assert(thread.turns.every((turn) => turn.status === 'completed'));
      // A session of before 0.5 has its messages in one turn: it did not store any.
      return thread.turns
        .flatMap(({ items }) => items.filter(({ type }) => type === 'user_message'))
        .map(({ payload }) => payload.text ?? payload.message.content[0].text);
    };
    assert.deepEqual(await words(), asked, `${version} does not have every turn`);
    for (let n = 0; n < turns; n++) {
      const text = `${version}, ${asked.length}` + (long ? ' and more'.repeat(3000) : '');
      await server.turn(id, text);
      asked.push(text);
      const sent = JSON.stringify(harness.requests.at(-1).messages);
      for (const earlier of asked)
        assert(sent.includes(earlier), `${version} did not send "${earlier.slice(0, 40)}"`);
    }
    assert.deepEqual(await words(), asked);
    await server.close();
    step(`${version}: ${asked.length} turns, all there and all sent to the model`);
    return id;
  }

  const threadId = await goOn(tag, before, { turns: 2 });
  // Before 0.5 sessions were files of another kind. Those are read and never written.
  if (await stat(join(harness.data, 'sessions-v2')).catch(() => undefined)) {
    await goOn('now', now, { threadId, turns: 2 });
    await goOn(tag, before, { threadId, turns: 1 });
    // Enough for the journal to be written anew.
    await goOn('now', now, { threadId, turns: 8, long: true });
    await goOn(tag, before, { threadId, turns: 1 });
    await goOn('now', now, { threadId, turns: 1 });

    // The new version is killed in the middle of a turn, and the old one goes on.
    const server = harness.start(now);
    await server.request('initialize');
    await server.turn(threadId, 'now, cut short', /^tool\.completed$/);
    await server.kill();
    for (const [version, bundle] of [
      [tag, before],
      ['now', now],
    ]) {
      const after = harness.start(bundle);
      await after.request('initialize');
      await after.turn(threadId, `${version}, after the end`);
      const { turns } = await after.request('thread/resume', { threadId });
      assert.equal(turns[asked.length].items[0].payload.text, 'now, cut short');
      assert.equal(turns[asked.length].status, 'interrupted');
      assert.equal(turns.at(-1).status, 'completed');
      await after.close();
      step(`${version}: goes on after a turn that was cut short`);
    }
  } else {
    const old = await filesIn(harness.data);
    await goOn('now', now, { threadId, turns: 2 });
    for (const [path, bytes] of old)
      if (/^(?:sessions|threads-v1)\//.test(path))
        assert.deepEqual(await readFile(join(harness.data, path)), bytes, `${path} was changed`);
    const added = asked.splice(2);
    await goOn(tag, before, { threadId, turns: 0 });
    asked.push(...added);
    await goOn('now', now, { threadId, turns: 1 });
  }
  report.status = 'ok';
} finally {
  await harness.close();
  await rm(work, { recursive: true, force: true });
  const text = JSON.stringify(report, null, 2) + '\n';
  if (output) await writeFile(resolve(output), text);
  process.stdout.write(text);
}
