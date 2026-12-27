// `deepcode web` as a program would use it: a turn that asks, over HTTP.

import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';

import {
  ProtocolClient,
  WebConnection,
  type ProtocolEvent,
  type ThreadSnapshot,
  type TurnSnapshot,
} from '@deepcode/app-server/client';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';

import { startModel, type ModelServer } from './model-server.test-util.js';
import { runWebCommand } from './web-cmd.js';

vi.setConfig({ testTimeout: 60_000 });

let root: string;
let home: string;
let cwd: string;
let model: ModelServer;
// `tsc` doesn't make the page, and the tests also run without a full build.
beforeAll(() => {
  const script = new URL('../../server/scripts/build-web.mjs', import.meta.url);
  execFileSync(process.execPath, [fileURLToPath(script)], { stdio: 'pipe' });
});
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'dc-web-')));
  home = join(root, '.deepcode');
  cwd = join(root, 'project');
  await Promise.all([mkdir(home), mkdir(cwd)]);
  for (const name of ['HOME', 'USERPROFILE']) vi.stubEnv(name, root);
  vi.stubEnv('DEEPSEEK_API_KEY', 'not-a-key');
  model = await startModel(({ results }) =>
    results.length
      ? 'Written.'
      : { tool: 'Write', input: { file_path: join(cwd, 'a.txt'), content: 'hello' } },
  );
  await writeFile(join(home, 'settings.json'), JSON.stringify({ baseURL: model.baseURL }));
});
afterEach(async () => {
  await model.close();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

const text = (stream: PassThrough): string => (stream.read() as Buffer | null)?.toString() ?? '';

async function start(port?: number) {
  const [output, errOutput] = [new PassThrough(), new PassThrough()];
  const stop = new AbortController();
  const ended = runWebCommand({ home, cwd, port, signal: stop.signal, output, errOutput });
  let printed = '';
  await vi.waitFor(() => {
    printed += text(output);
    expect(printed).toContain('Ctrl+C');
  });
  const [, url, token] = /(http:\S+)#token=(\S+)/.exec(printed)!;
  return { url: url!, token: token!, stop: () => stop.abort(), ended, errOutput };
}

it('serves the page, and turns that ask before they write', async () => {
  const web = await start();
  const page = await fetch(web.url);
  expect(await page.text()).toContain('main.js');
  expect((await fetch(new URL('main.js', web.url))).status).toBe(200);

  const client = new ProtocolClient(new WebConnection({ url: web.url, token: web.token }));
  const events: ProtocolEvent[] = [];
  client.subscribe((event) => events.push(event));
  const { capabilities, host } = await client.connect();
  expect(capabilities).toMatchObject({ owners: true, attention: true, steering: true });
  // Nothing on the page shows shells, so none may stay behind.
  expect(capabilities.shells).toBeUndefined();
  const thread = await client.request<ThreadSnapshot>('thread/start', { cwd: host!.cwd });
  const turn = await client.request<TurnSnapshot>('turn/start', {
    threadId: thread.id,
    input: { text: 'write a file' },
  });
  const asked = () => events.find((event) => event.type === 'approval.requested');
  await expect.poll(asked, { timeout: 20_000 }).toBeDefined();
  await expect(readFile(join(cwd, 'a.txt'), 'utf8')).rejects.toThrow('ENOENT');
  const { requestId } = asked() as { requestId: string };
  await client.request('approval/respond', {
    ...{ threadId: thread.id, turnId: turn.id, requestId, decision: 'allow' },
  });
  await expect
    .poll(() => events.some(({ type }) => type === 'turn.completed'), { timeout: 20_000 })
    .toBe(true);
  expect(await readFile(join(cwd, 'a.txt'), 'utf8')).toBe('hello');

  await client.close();
  web.stop();
  expect(await web.ended).toBe(0);
  await expect(fetch(web.url)).rejects.toThrow();
});

it('stops the turns that run when it is closed', async () => {
  const web = await start();
  const client = new ProtocolClient(new WebConnection({ url: web.url, token: web.token }));
  await client.connect();
  const { id } = await client.request<ThreadSnapshot>('thread/start', { cwd });
  const ended = new Promise((resolve) =>
    client.subscribe((event) => event.type === 'turn.interrupted' && resolve(event)),
  );
  const asked = new Promise((resolve) =>
    client.subscribe((event) => event.type === 'approval.requested' && resolve(event)),
  );
  await client.request('turn/start', { threadId: id, input: { text: 'write a file' } });
  await asked;
  web.stop();
  await ended;
  expect(await web.ended).toBe(0);
  await expect(readFile(join(cwd, 'a.txt'), 'utf8')).rejects.toThrow('ENOENT');
  await client.close();
});

it('says when the port is taken', async () => {
  const web = await start();
  const port = Number(new URL(web.url).port);
  const errOutput = new PassThrough();
  const signal = new AbortController().signal;
  const again = { home, cwd, port, signal, output: new PassThrough(), errOutput };
  expect(await runWebCommand(again)).toBe(1);
  expect(text(errOutput)).toBe(`Port ${port} is in use. Choose another one.\n`);
  web.stop();
  await web.ended;
});
