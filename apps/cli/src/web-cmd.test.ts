// `deepcode web` as a program would use it: a turn that asks, over HTTP.

import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';

import { ProtocolClient, WebConnection, type ProtocolEvent } from '@deepcode/app-server/client';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';

import { startModel, type ModelServer } from './model-server.test-util.js';
import { runWebCommand, type WebCommandOptions } from './web-cmd.js';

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

async function start(options: Partial<WebCommandOptions> = {}) {
  const [output, errOutput] = [new PassThrough(), new PassThrough()];
  const stop = new AbortController();
  const ended = runWebCommand({
    ...{ home, cwd, signal: stop.signal, output, errOutput, ...options },
  });
  let printed = '';
  await vi.waitFor(() => {
    printed += text(output);
    expect(printed).toContain('Ctrl+C');
  });
  const [, url, token] = /(http:\S+)#token=(\S+)/.exec(printed)!;
  const printedNow = (): string => (printed += text(output));
  return { url: url!, token: token!, stop: () => stop.abort(), ended, errOutput, printedNow };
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
  // Nothing on the page shows what runs on, so nothing may.
  expect(capabilities.jobs).toBeUndefined();
  const thread = await client.request('thread/start', { cwd: host!.cwd });
  const turn = await client.request('turn/start', {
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
  const { id } = await client.request('thread/start', { cwd });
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

/** What a command that ends by itself writes. */
async function run(...command: string[]) {
  const [output, errOutput] = [new PassThrough(), new PassThrough()];
  const { signal } = new AbortController();
  const code = await runWebCommand({ home, cwd, signal, output, errOutput, command });
  return { code, output: text(output), errOutput: text(errOutput) };
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

it('pairs a phone, which approves once, and is forgotten again', async () => {
  expect(await run('pair')).toMatchObject({ code: 1, errOutput: expect.stringContaining('First') });
  const remote = 'my-mac.example';
  const web = await start({ port: await freePort(), remote });
  expect(web.printedNow()).toContain(`https://${remote} to ${web.url.slice(0, -1)}`);
  const code = (printed: string): string => /#pair=(\S+)/.exec(printed)![1]!;
  const first = code(web.printedNow());
  // Another terminal makes a new code; the one before it is no good any more.
  const { output } = await run('pair');
  expect(output).toContain(`https://${remote}/#pair=`);
  const show = (shown: string) =>
    fetch(new URL('api/devices', web.url), {
      method: 'POST',
      headers: { authorization: `Bearer ${shown}`, 'content-type': 'application/json' },
      body: '{"name":"Phone"}',
    });
  expect((await show(first)).status).toBe(401);
  const { secret } = (await (await show(code(output))).json()) as { secret: string };

  const desk = new ProtocolClient(new WebConnection({ url: web.url, token: web.token }));
  const phone = new ProtocolClient(new WebConnection({ url: web.url, token: secret }));
  await Promise.all([desk.connect(), phone.connect()]);
  const { id: threadId } = await desk.request('thread/start', { cwd });
  const turn = await desk.request('turn/start', { threadId, input: { text: 'write a file' } });
  const asked = async () =>
    (await phone.request('attention/list')).items.find((item) => item.kind === 'approval');
  await expect.poll(asked, { timeout: 20_000 }).toBeDefined();
  // It says which mode the agent works in.
  expect(await asked()).toMatchObject({ toolName: 'Write', mode: 'default' });
  const { requestId } = (await asked()) as { requestId: string };
  await phone.request('approval/respond', {
    ...{ threadId, turnId: turn.id, requestId, decision: 'allow' },
  });
  await expect
    .poll(() => readFile(join(cwd, 'a.txt'), 'utf8').catch(() => ''), { timeout: 20_000 })
    .toBe('hello');
  expect(web.printedNow()).toMatch(/Paired: Phone \(\w+\)\n.*Phone allowed Write once/);

  const [id] = (await run('devices')).output.split('  ');
  expect(await run('forget')).toMatchObject({ code: 1 });
  expect(await run('forget', 'nobody')).toMatchObject({ code: 1 });
  expect(await run('forget', id!)).toMatchObject({
    code: 0,
    output: "Phone can't get in any more.\n",
  });
  expect((await run('devices')).output).toBe('No devices are paired.\n');
  await expect(phone.request('attention/list')).rejects.toThrow('does not accept');
  await Promise.all([desk.close(), phone.close()]);
  web.stop();
  expect(await web.ended).toBe(0);
});

it('needs a port for the tunnel, and knows its own commands', async () => {
  const [output, errOutput] = [new PassThrough(), new PassThrough()];
  const { signal } = new AbortController();
  const options = { home, cwd, signal, output, errOutput };
  expect(await runWebCommand({ ...options, remote: 'my-mac.example' })).toBe(1);
  expect(text(errOutput)).toContain('--remote needs --port');
  expect(await run('serve')).toMatchObject({
    code: 1,
    errOutput: expect.stringContaining('Usage'),
  });
});
