import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { createInterface } from 'node:readline';
import { clearTimeout, setTimeout } from 'node:timers';
import { fileURLToPath, URL } from 'node:url';

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const reportPath = join(cliRoot, 'dist/npm/package-report.json');
const report = JSON.parse(await readFile(reportPath, 'utf8'));
const temporary = await mkdtemp(join(tmpdir(), 'deepcode-npm-check-'));
const home = join(temporary, 'home');
const workspace = join(temporary, 'workspace');
const install = join(temporary, 'install');
const environment = { HOME: home, PATH: '', DEEPCODE_HOME: join(home, '.deepcode') };
const compiler = createRequire(import.meta.url).resolve('typescript/bin/tsc');
const strict = '--strict --noUncheckedIndexedAccess --target es2022 --module nodenext'.split(' ');
try {
  await Promise.all([home, workspace, install].map((path) => mkdir(path)));
  await writeFile(join(install, 'package.json'), '{"private":true}\n');
  await writeFile(join(temporary, 'npmrc'), '');
  // The install deliberately has neither workspace links nor registry access.
  // Optional SDK availability is a separate path, exercised below.
  execFileSync(
    'npm',
    [
      'install',
      '--offline',
      '--ignore-scripts',
      '--omit=optional',
      '--no-audit',
      '--no-fund',
      '--package-lock=false',
      '--userconfig',
      join(temporary, 'npmrc'),
      '--cache',
      join(temporary, 'cache'),
      report.tarball,
    ],
    {
      cwd: install,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  const packageRoot = join(install, 'node_modules/@oratis/deepcode');
  const bin = join(install, 'node_modules/.bin/deepcode');
  const manifest = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'));
  assert.equal(manifest.version, report.version);
  assert.equal(manifest.dependencies, undefined);
  assert.equal(manifest.scripts, undefined);
  assert.equal(manifest.optionalDependencies['@anthropic-ai/claude-agent-sdk'], '0.3.310');
  const notices = await readFile(join(packageRoot, 'THIRD_PARTY_NOTICES.md'), 'utf8');
  for (const dependency of [
    '- @deepseek-ai/cordis 4.1.0: MIT',
    '- @deepseek-ai/cosmokit 1.9.0: MIT',
    '- @modelcontextprotocol/sdk ',
    '- openai ',
  ])
    assert(notices.includes(dependency), `Missing ${dependency} notice`);
  assert(notices.includes('Permission is hereby granted'));
  const bill = JSON.parse(
    await readFile(join(cliRoot, `dist/npm/deepcode-cli-${report.version}.cdx.json`), 'utf8'),
  );
  assert(bill.components.length > 15);
  for (const { name, version } of bill.components)
    assert(notices.includes(`\n- ${name} ${version}: `), `${name} has no notice`);
  const schema = JSON.parse(
    await readFile(join(packageRoot, 'schemas/settings.schema.json'), 'utf8'),
  );
  assert.equal(schema.type, 'object');
  const run = (args, extraEnv = {}) =>
    execFileSync(process.execPath, [bin, ...args], {
      cwd: workspace,
      env: { ...environment, ...extraEnv },
      encoding: 'utf8',
      timeout: 15_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  assert.equal(run(['--version']).trim(), report.version);
  assert.equal(
    execFileSync(bin, ['--version'], {
      cwd: workspace,
      env: { ...environment, PATH: dirname(process.execPath) },
      encoding: 'utf8',
      timeout: 5_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim(),
    report.version,
  );
  assert.match(run(['--help']), /app-server/);
  const skills = JSON.parse(run(['skills', 'list', '--json']));
  const expected = (await readdir(join(packageRoot, 'skills'))).sort();
  assert.deepEqual(
    skills
      .filter((skill) => skill.source === 'builtin')
      .map((skill) => skill.name)
      .sort(),
    expected,
  );
  assert.match(run(['profile', 'inspect', '--profile', 'headless']), /headless/);

  let threadId;
  await journey(bin, async (request) => {
    const init = await request('initialize');
    assert.equal(init.protocolVersion, 1);
    assert.equal(init.capabilities.sessionJournal, true);
    threadId = (await request('thread/start', { cwd: workspace })).id;
    assert.equal((await request('thread/read', { threadId })).id, threadId);
    await request('thread/rename', { threadId, title: 'Installed CLI smoke' });
    await request('runtime/capabilities', { cwd: workspace });
    const diagnostics = await request('config/diagnostics', { cwd: workspace });
    assert(['trusted', 'untrusted', 'plan-only'].includes(diagnostics.trustStatus));
    assert.deepEqual(
      await request('session/snapshots', { threadId, path: join(workspace, 'file.txt') }),
      [],
    );
    const deleted = await request('thread/fork', { threadId });
    await request('thread/delete', { threadId: deleted.id });
    const archived = await request('thread/fork', { threadId });
    await request('thread/archive', { threadId: archived.id });
    assert.equal((await request('thread/list')).threads.length, 1);
  });
  await journey(bin, async (request) => {
    await request('initialize');
    const thread = await request('thread/resume', { threadId });
    assert.equal(thread.id, threadId);
    assert.equal(thread.title, 'Installed CLI smoke');
  });

  await webJourney(bin);
  await acpJourney(bin);
  await sdkJourney();
  await pluginJourney(run);

  const settings = join(temporary, 'sdk-settings.json');
  await writeFile(settings, JSON.stringify({ engine: 'claude-sdk' }));
  const sdkArgs = [
    '-p',
    'packaging probe',
    '--settings',
    settings,
    '--model',
    'kimi-k2.5',
    '--mode',
    'plan',
  ];
  const sdkEnvironment = { MOONSHOT_API_KEY: 'local-packaging-fixture' };
  assert.throws(
    () => run(sdkArgs, sdkEnvironment),
    (error) => {
      assert.match(error.stderr, /Claude SDK optional runtime is unavailable/);
      return true;
    },
  );
  // Resolve the optional SDK next to the installed CLI, not back in the checkout.
  // This fake module produces no tools, subprocesses, credentials or requests.
  const fixture = join(packageRoot, 'node_modules/@anthropic-ai/claude-agent-sdk');
  await mkdir(fixture, { recursive: true });
  await writeFile(
    join(fixture, 'package.json'),
    JSON.stringify({
      name: '@anthropic-ai/claude-agent-sdk',
      version: '0.3.310',
      type: 'module',
      exports: './index.js',
    }),
  );
  await writeFile(
    join(fixture, 'index.js'),
    `
export function createSdkMcpServer() { return { instance: { server: { setRequestHandler() {} }, async close() {} } }; }
export function query() {
  const stream = (async function* () {
    yield { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'installed-sdk-fixture-ok' } } };
    yield { type: 'assistant', message: { content: [{ type: 'text', text: 'installed-sdk-fixture-ok' }] } };
    yield { type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', num_turns: 1, usage: { input_tokens: 1, output_tokens: 1 } };
  })();
  stream.close = () => {};
  return stream;
}
`,
  );
  assert.match(run(sdkArgs, sdkEnvironment), /installed-sdk-fixture-ok/);
  report.validation = {
    status: 'passed',
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    checks: [
      'isolated offline tarball install',
      'version/help',
      'all builtin skills',
      'schema asset/profile',
      'stdio session lifecycle',
      'restart durability',
      'web host and page',
      'agent for editors',
      'client SDK and its types',
      'optional SDK absent/present',
    ],
  };
  await writeFile(reportPath, JSON.stringify(report, null, 2) + '\n');
  process.stdout.write(JSON.stringify(report, null, 2) + '\n');
} finally {
  await rm(temporary, { recursive: true, force: true });
}

async function webJourney(bin) {
  const child = spawn(process.execPath, [bin, 'web'], {
    cwd: workspace,
    env: environment,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const exit = new Promise((resolve) => child.once('exit', resolve));
  const late = setTimeout(() => child.kill('SIGKILL'), 10_000);
  try {
    let address;
    for await (const line of createInterface({ input: child.stdout })) {
      address = /(http:\S+)#token=(\S+)/.exec(line);
      if (address) break;
    }
    assert(address, 'deepcode web printed no address');
    const [, url, token] = address;
    for (const file of ['', 'main.js', 'style.css'])
      assert.equal((await globalThis.fetch(new URL(file, url))).status, 200);
    const joined = await globalThis.fetch(new URL('api/clients', url), {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
    });
    const { secret } = await joined.json();
    const answer = await globalThis.fetch(new URL('api/request', url), {
      method: 'POST',
      headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
      body: JSON.stringify({ id: 1, method: 'thread/list', params: {} }),
    });
    assert.equal((await answer.json()).result.threads.length, 1);
    child.kill('SIGINT');
    assert.equal(await exit, 0);
  } finally {
    clearTimeout(late);
    child.kill('SIGKILL');
  }
}

/** Node in the folder that has the package, without anything else to find. */
function node(args) {
  return execFileSync(process.execPath, args, {
    cwd: install,
    env: { ...environment, PATH: '/usr/bin:/bin' },
    encoding: 'utf8',
    timeout: 60_000,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
}

/** What `plugins new` writes has to pass the types of the package, and run. */
async function pluginJourney(run) {
  const folder = join(install, 'word-tools');
  run(['plugins', 'new', folder]);
  node([compiler, ...strict, '--allowJs', '--checkJs', '--noEmit', join(folder, 'index.js')]);
  await writeFile(join(workspace, 'three.md'), 'three words here');
  const input = JSON.stringify({ file: 'three.md' });
  assert.equal(run(['plugins', 'test', folder, 'count_words', input]), 'three.md has 3 words.\n');
}

async function sdkJourney() {
  await writeFile(
    join(install, 'consumer.mts'),
    `import { DeepCode, type TurnResult } from '@oratis/deepcode/sdk';
const [cwd, home] = process.argv.slice(2) as [string, string];
const deepcode = await DeepCode.start({ home });
const session = await deepcode.newSession({ cwd });
const known = await deepcode.sessions();
if (!known.some(({ id }) => id === session.id)) throw new Error('The session is not listed');
const { rows } = await deepcode.client.request('usage/summary').catch(() => ({ rows: [] }));
const days: string[] = rows.map(({ day }) => day);
// @ts-expect-error A turn needs an input.
await deepcode.client.request('turn/start', { threadId: session.id }).catch(() => days);
const turn = session.send('hi', { approve: ({ rule }) => (rule ? 'always' : 'deny') });
const { status }: TurnResult = await turn.result;
await deepcode.close();
if (status !== 'failed') throw new Error(\`Without a key a turn is \${status}\`);
console.log('done');
`,
  );
  const roots = join(cliRoot, 'node_modules/@types');
  node([compiler, ...strict, '--typeRoots', roots, '--types', 'node', 'consumer.mts']);
  assert.equal(node(['consumer.mjs', workspace, environment.DEEPCODE_HOME]), 'done\n');
}

async function acpJourney(bin) {
  const child = spawn(process.execPath, [bin, 'acp'], {
    cwd: workspace,
    env: { ...environment, DEEPSEEK_API_KEY: 'local-packaging-fixture' },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const exit = new Promise((resolve) => child.once('exit', resolve));
  const late = setTimeout(() => child.kill('SIGKILL'), 10_000);
  // Every line has to be a message.
  const answers = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const call = async (id, method, params) => {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    const answer = JSON.parse((await answers.next()).value);
    assert.equal(answer.id, id, JSON.stringify(answer));
    assert(answer.result, JSON.stringify(answer));
    return answer.result;
  };
  try {
    const { protocolVersion } = await call(1, 'initialize', { protocolVersion: 1 });
    assert.equal(protocolVersion, 1);
    const { sessionId } = await call(2, 'session/new', { cwd: workspace, mcpServers: [] });
    const { sessions } = await call(3, 'session/list', { cwd: workspace });
    assert(sessions.some((session) => session.sessionId === sessionId));
    child.stdin.end();
    assert.equal(await exit, 0);
  } finally {
    clearTimeout(late);
    child.kill('SIGKILL');
  }
}

async function journey(bin, body) {
  const child = spawn(process.execPath, [bin, 'app-server'], {
    cwd: workspace,
    env: environment,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const reader = createInterface({ input: child.stdout });
  const pending = new Map();
  let sequence = 0;
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  const exit = new Promise((resolve, reject) => {
    child.once('exit', (code) => resolve(code));
    child.once('error', reject);
  });
  reader.on('line', (line) => {
    try {
      const response = JSON.parse(line);
      if (response.id === null && response.error) throw new Error(JSON.stringify(response.error));
      const waiter = pending.get(response.id);
      if (waiter) {
        pending.delete(response.id);
        if (response.error) waiter.reject(new Error(JSON.stringify(response.error)));
        else waiter.resolve(response.result);
      }
    } catch (error) {
      for (const waiter of pending.values()) waiter.reject(error);
      pending.clear();
    }
  });
  const request = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++sequence;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`${method} timed out: ${stderr}`));
      }, 5_000);
      pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
    });
  try {
    await body(request);
    child.stdin.end();
    assert.equal(
      await Promise.race([
        exit,
        new Promise((_, reject) => {
          const timer = setTimeout(() => reject(new Error('app-server shutdown timeout')), 5_000);
          timer.unref();
        }),
      ]),
      0,
      stderr,
    );
  } finally {
    child.kill('SIGKILL');
    reader.close();
    for (const waiter of pending.values()) waiter.reject(new Error('app-server closed'));
  }
}
