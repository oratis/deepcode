// A small MCP server in a process of its own, with the bad habits real ones have.

import { spawnSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import process from 'node:process';

import type { McpServerConfig } from '../config/types.js';

const SOURCE = `
import { createInterface } from 'node:readline';
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
const { log, habit = '' } = JSON.parse(process.argv[2]);
const has = (name) => habit.split(' ').includes(name);
if (log) appendFileSync(log, process.pid + '\\n');
if (has('fails')) { console.error('\\x1b[31mAPI key is missing\\x1b[0m'); process.exit(3); }
if (has('stubborn')) { process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); }
if (has('helper')) appendFileSync(log, spawn('sleep', ['60'], { stdio: 'ignore' }).pid + '\\n');
const tools = ['pid', 'cwd', 'crash', 'slow', 'add', 'twice', ...(has('twice') ? ['twice'] : [])];
const send = (message) => console.log(JSON.stringify({ jsonrpc: '2.0', ...message }));
const say = (id, text) => send({ id, result: { content: [{ type: 'text', text }] } });
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') {
    if (has('silent')) return;
    send({ id, result: { protocolVersion: params.protocolVersion, serverInfo: { name: 'fake', version: '1' },
      capabilities: { tools: { listChanged: true } } } });
  } else if (method === 'tools/list') {
    // One per page.
    const at = Number(params?.cursor ?? 0);
    send({ id, result: { tools: [{ name: tools[at], description: tools[at], inputSchema: { type: 'object' } }],
      ...(at + 1 < tools.length && { nextCursor: String(at + 1) }) } });
  } else if (method === 'tools/call') {
    const { name, arguments: input } = params;
    if (name === 'crash') process.exit(7);
    else if (name === 'cwd') say(id, process.cwd());
    else if (name === 'slow') {
      writeFileSync(input.started, 'yes');
      setTimeout(() => { writeFileSync(input.file, 'written late'); say(id, 'done'); }, input.ms);
    } else if (name === 'add') {
      tools.push('added');
      send({ method: 'notifications/tools/list_changed' });
      say(id, 'added');
    } else say(id, String(process.pid));
  } else if (id !== undefined && !params?.uri?.endsWith('/never')) {
    send({ id, error: { code: -32601, message: 'Method not found' } });
  }
});
`;

export interface FakeServers {
  /** A configuration that starts one. `habit` is any of the words in the source. */
  server(name: string, habit?: string): McpServerConfig;
  /** The processes that were started under this name, oldest first. */
  started(name: string): Promise<number[]>;
}

export async function fakeServers(folder: string): Promise<FakeServers> {
  const script = join(folder, 'server.mjs');
  await writeFile(script, SOURCE);
  const log = (name: string): string => join(folder, `${name}.pids`);
  return {
    server: (name, habit) => ({
      command: process.execPath,
      args: [script, JSON.stringify({ log: log(name), habit })],
    }),
    started: async (name) =>
      (await readFile(log(name), 'utf8').catch(() => '')).split('\n').filter(Boolean).map(Number),
  };
}

/** Not counting one that has ended but that the system hasn't collected yet. */
export function alive(pid: number): boolean {
  const { stdout } = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' });
  return /^[^ZE]+$/.test(stdout.trim());
}
