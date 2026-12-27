// External plugin code is isolated by default and talks only through a revocable broker.
import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { SandboxConfig } from '../../config/types.js';
import type { InstalledPlugin } from '../manifest.js';
import { pluginRequests, type PluginRequest } from '../permissions.js';
import type { PluginCapabilityBridge } from '../wireup.js';
import { pluginSpawnPlan } from './isolation.js';
import { TOOL_HOST } from './tool-host.js';

export interface RpcRequest {
  id: string;
  method: string;
  params: Record<string, unknown>;
}
export interface RpcResponse {
  id: string;
  result?: unknown;
  error?: { code: number; message: string };
}
export interface PluginSubprocessOpts {
  plugin: InstalledPlugin;
  token: string;
  host: PluginCapabilityBridge;
  /** Default isolation; only explicit danger-full-access / enabled:false opts out. */
  sandbox?: SandboxConfig;
  /** Run the tools it exports. Without this, the program speaks the protocol itself. */
  tools?: boolean;
}
/** A tool that runs. Its requests count as made by it, and end with it. */
interface ToolCall {
  signal: AbortSignal;
  /** Runs something as if the tool had done it: the same turn, mode and caller. */
  within: <T>(work: () => T) => T;
  requests: Set<Promise<void>>;
}
const FRAME_LIMIT = 1024 * 1024;
const REQUEST_LIMIT = 64;
const STARTUP_MS = 5_000;
/** A module that takes longer to load than this is taken to be at work. */
const LOAD_MS = 2_000;
const CLEANUP_MS = 1_500;
/** For a tool that was cancelled to end by itself. */
const CANCEL_MS = 300;
const READY = '__deepcode_ready__';
const LOADED = '__deepcode_loaded__';
const BOOTSTRAP = `const tell=(id,rest)=>process.stdout.write(JSON.stringify({id,...rest})+'\\n');
tell('${READY}',{result:true});
import(require('node:url').pathToFileURL(process.argv[1]).href).then(()=>tell('${LOADED}',{result:true}),
e=>{console.error(e);process.exitCode=1;tell('${LOADED}',{error:{message:String(e?.message??e)}});process.exit();});`;
/** What a request of the plugin needs; the others need nothing. */
const NEEDS: Record<string, PluginRequest> = {
  fs_read: 'read',
  fs_write: 'write',
  bash: 'run',
  fetch: 'fetch',
};

export class PluginSubprocess {
  private child: ChildProcess | undefined;
  private readonly controller = new AbortController();
  private readonly pendingRequests = new Map<
    string,
    { resolve: (r: unknown) => void; reject: (e: Error) => void }
  >();
  private readonly inbound = new Set<Promise<void>>();
  private readonly calls = new Map<string, ToolCall>();
  private buffer = '';
  private nextId = 1;
  private alive = false;
  private groupKilled = false;
  private killFailure: Error | undefined;
  private scratch: string | undefined;
  private stopping: Promise<void> | undefined;
  private exited: Promise<void> = Promise.resolve();

  /** What it may ask for; the user saw this list before installing it. */
  private readonly requests: Set<PluginRequest>;

  constructor(private readonly opts: PluginSubprocessOpts) {
    this.requests = new Set(pluginRequests(opts.plugin.manifest));
  }
  get plugin(): InstalledPlugin {
    return this.opts.plugin;
  }
  get isAlive(): boolean {
    return this.alive;
  }

  async start(): Promise<void> {
    if (this.child || this.controller.signal.aborted)
      throw new Error('Plugin subprocess cannot be restarted');
    this.scratch = await mkdtemp(join(tmpdir(), 'deepcode-plugin-'));
    try {
      const plan = await pluginSpawnPlan(this.opts.plugin.path, this.scratch, this.opts.sandbox);
      const child = (this.child = spawn(
        plan.command,
        [
          ...plan.args,
          '--input-type=commonjs',
          '-e',
          this.opts.tools ? TOOL_HOST : BOOTSTRAP,
          resolve(this.opts.plugin.path, 'index.js'),
          ...(this.opts.tools ? toolNames(this.opts.plugin) : []),
        ],
        {
          stdio: ['pipe', 'pipe', 'pipe'],
          cwd: plan.cwd,
          detached: process.platform !== 'win32',
          env: { ...plan.env, DEEPCODE_PLUGIN_TOKEN: this.opts.token },
        },
      ));
      const heard = (id: string): Promise<void> => {
        const answer = new Promise<void>((done, reject) => {
          this.pendingRequests.set(id, { resolve: () => done(), reject });
        });
        answer.catch(() => undefined); // It may come after nobody waits for it.
        return answer;
      };
      const ready = heard(READY);
      const loaded = heard(LOADED);
      this.alive = true;
      this.exited = new Promise<void>((resolveExit) => {
        child.once('error', (error) => {
          this.revoke(error);
          resolveExit();
        });
        child.once('exit', (code) => {
          // Of its own accord and without an error, a plugin may end at any time.
          if (code === 0) this.pendingRequests.get(LOADED)?.resolve(true);
          this.revoke(new Error(`plugin subprocess exited${code ? ` with code ${code}` : ''}`));
          this.killGroup('SIGKILL'); // Even a completed leader must not leave descendants.
        });
        child.once('close', () => resolveExit());
      });
      child.stdin!.on('error', () => {
        /* peer closed its input */
      });
      child.stdout!.setEncoding('utf8');
      child.stdout!.on('data', (chunk: string) => {
        this.buffer += chunk;
        if (Buffer.byteLength(this.buffer) > FRAME_LIMIT) {
          this.failProtocol();
          return;
        }
        for (let nl = this.buffer.indexOf('\n'); nl !== -1; nl = this.buffer.indexOf('\n')) {
          const line = this.buffer.slice(0, nl);
          this.buffer = this.buffer.slice(nl + 1);
          if (line.trim()) this.handleLine(line);
        }
      });
      child.stderr!.on('data', (chunk: Buffer) => {
        process.stderr.write(`[plugin ${this.plugin.manifest.name}] ${chunk.toString('utf8')}`);
      });
      await bounded(ready, STARTUP_MS, 'Plugin failed to start under isolation');
      await Promise.race([loaded, sleep(LOAD_MS, undefined, { ref: false })]);
    } catch (error) {
      await this.stop();
      throw error;
    }
  }

  private revoke(error = new Error('plugin stopped')): void {
    this.alive = false;
    this.controller.abort();
    for (const pending of this.pendingRequests.values()) pending.reject(error);
    this.pendingRequests.clear();
  }
  private killGroup(signal: NodeJS.Signals): void {
    const child = this.child;
    if (!child?.pid || this.groupKilled) return;
    try {
      if (process.platform !== 'win32') process.kill(-child.pid, signal);
      else child.kill(signal);
      if (signal === 'SIGKILL') this.groupKilled = true;
      this.killFailure = undefined;
    } catch (error) {
      // macOS refuses (EPERM) while the program has ended and nobody has taken
      // note of it yet. So only the last attempt says whether it worked.
      this.killFailure = undefined;
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') this.groupKilled = true;
      else
        this.killFailure = new Error(
          'cleanup_incomplete: plugin process group could not be stopped',
          { cause: error },
        );
    }
  }
  stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    this.revoke();
    this.stopping = this.cleanup();
    return this.stopping;
  }
  private async cleanup(): Promise<void> {
    this.killGroup('SIGTERM');
    // Escalation is independent of leader exit: inherited pipes/descendants may survive it.
    const force = setTimeout(() => this.killGroup('SIGKILL'), 150);
    try {
      await bounded(
        Promise.all([this.exited, ...this.inbound]),
        CLEANUP_MS,
        'cleanup_incomplete: plugin requests/process did not stop',
      );
      this.killGroup('SIGKILL');
      if (this.killFailure) throw this.killFailure;
      if (this.scratch) await rm(this.scratch, { recursive: true, force: true });
    } finally {
      clearTimeout(force);
    }
  }
  async invoke<T = unknown>(
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<T> {
    signal?.throwIfAborted();
    if (!this.child || !this.alive) throw new Error('plugin not running');
    if (this.pendingRequests.size >= REQUEST_LIMIT)
      throw new Error('plugin request limit exceeded');
    const id = `req-${this.nextId++}`;
    const abort = () => {
      void this.stop().catch(() => undefined);
    };
    signal?.addEventListener('abort', abort, { once: true });
    try {
      return await new Promise<T>((resolveResult, reject) => {
        this.pendingRequests.set(id, { resolve: (r) => resolveResult(r as T), reject });
        this.child!.stdin!.write(JSON.stringify({ id, method, params }) + '\n');
      });
    } finally {
      signal?.removeEventListener('abort', abort);
    }
  }
  /**
   * Call a tool of the program. Resolves when it has ended and nothing it asked
   * for is still under way. A cancelled one gets a moment to end; then the whole
   * process is stopped.
   */
  async callTool(
    name: string,
    input: Record<string, unknown>,
    { signal, cwd }: { signal?: AbortSignal; cwd?: string } = {},
  ): Promise<unknown> {
    signal?.throwIfAborted();
    if (!this.child || !this.alive) throw new Error('plugin not running');
    if (this.pendingRequests.size >= REQUEST_LIMIT)
      throw new Error('plugin request limit exceeded');
    const id = `call-${this.nextId++}`;
    const over = new AbortController();
    const call: ToolCall = {
      signal: AbortSignal.any([over.signal, this.controller.signal, ...(signal ? [signal] : [])]),
      within: AsyncLocalStorage.snapshot(),
      requests: new Set(),
    };
    this.calls.set(id, call);
    const answer = new Promise<unknown>((resolveResult, reject) => {
      this.pendingRequests.set(id, { resolve: resolveResult, reject });
    });
    const ended = answer.catch(() => undefined);
    const send = (message: object): boolean =>
      this.alive && this.child!.stdin!.write(JSON.stringify(message) + '\n');
    let cancelled: Promise<void> | undefined;
    const cancel = (): void => {
      send({ id, method: 'cancel' });
      cancelled = Promise.race([ended, sleep(CANCEL_MS, 'late')]).then((result) =>
        result === 'late' ? this.stop() : undefined,
      );
      cancelled.catch(() => undefined);
    };
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      send({ id, method: 'tool', params: { name, input, cwd } });
      await ended;
      await cancelled;
      signal?.throwIfAborted();
      return await answer;
    } finally {
      signal?.removeEventListener('abort', cancel);
      this.pendingRequests.delete(id);
      this.calls.delete(id);
      over.abort();
      await Promise.allSettled(call.requests);
    }
  }

  private failProtocol(): void {
    process.stderr.write(`[plugin ${this.plugin.manifest.name}] invalid or oversized RPC frame\n`);
    this.revoke(new Error('invalid or oversized RPC frame'));
    void this.stop().catch((error: unknown) =>
      process.stderr.write(`${(error as Error).message}\n`),
    );
  }
  private handleLine(line: string): void {
    if (!this.alive) return;
    let msg: Record<string, unknown>;
    try {
      const value: unknown = JSON.parse(line);
      if (!value || typeof value !== 'object' || Array.isArray(value))
        throw new Error('invalid frame');
      msg = value as Record<string, unknown>;
      if (typeof msg.id !== 'string') throw new Error('invalid id');
    } catch {
      this.failProtocol();
      return;
    }
    const id = msg.id as string;
    if ('method' in msg) {
      if (
        typeof msg.method !== 'string' ||
        !msg.params ||
        typeof msg.params !== 'object' ||
        Array.isArray(msg.params) ||
        this.inbound.size >= REQUEST_LIMIT
      ) {
        this.failProtocol();
        return;
      }
      const request = msg as unknown as RpcRequest;
      const call = this.calls.get(String(request.params.call));
      const work = call
        ? call.within(() => this.handlePluginRequest(request, call))
        : this.handlePluginRequest(request);
      this.inbound.add(work);
      call?.requests.add(work);
      void work.finally(() => {
        this.inbound.delete(work);
        call?.requests.delete(work);
      });
      return;
    }
    const pending = this.pendingRequests.get(id);
    if (!pending) return;
    this.pendingRequests.delete(id);
    // What the program says about itself. Of the protocol itself there is nothing to say.
    if ((id === LOADED || this.opts.tools) && msg.error) {
      const { message } = msg.error as { message?: unknown };
      pending.reject(new Error(String(message).slice(0, 4_000)));
    } else if (msg.error) pending.reject(new Error('plugin RPC error'));
    else pending.resolve(msg.result);
  }
  private async handlePluginRequest(req: RpcRequest, call?: ToolCall): Promise<void> {
    if (req.params.token !== this.opts.token) {
      this.respond(req.id, undefined, { code: -32001, message: 'invalid token' });
      return;
    }
    const str = (key: string) => {
      const value = req.params[key];
      if (typeof value !== 'string') throw new Error(`Invalid ${key}`);
      return value;
    };
    try {
      if (this.opts.tools && !call)
        throw new Error('Only a tool that is running can ask for something');
      const signal = call?.signal ?? this.controller.signal;
      signal.throwIfAborted();
      const need = Object.hasOwn(NEEDS, req.method) ? NEEDS[req.method] : undefined;
      if (need && !this.requests.has(need))
        throw new Error(`plugin.json does not list the permission "${need}"`);
      let result: unknown;
      switch (req.method) {
        case 'fs_read':
          result = await this.opts.host.fs_read(str('path'), signal);
          break;
        case 'fs_write':
          await this.opts.host.fs_write(str('path'), str('content'), signal);
          result = { ok: true };
          break;
        case 'bash':
          result = await this.opts.host.bash(str('command'), signal);
          break;
        case 'fetch':
          result = await this.opts.host.fetch(
            str('url'),
            {
              method: req.params.method === undefined ? undefined : str('method'),
              body: req.params.body === undefined ? undefined : str('body'),
            },
            signal,
          );
          break;
        case 'log':
          process.stderr.write(`[plugin ${this.plugin.manifest.name}] ${str('msg')}\n`);
          result = { ok: true };
          break;
        default:
          throw new Error(`Unknown plugin method: ${req.method}`);
      }
      this.respond(req.id, result);
    } catch (error) {
      this.respond(req.id, undefined, { code: -32000, message: (error as Error).message });
    }
  }
  private respond(id: string, result?: unknown, error?: RpcResponse['error']): void {
    if (this.alive) this.child!.stdin!.write(JSON.stringify({ id, result, error }) + '\n');
  }
}
async function bounded<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
function toolNames({ manifest }: InstalledPlugin): string[] {
  return (manifest.contributes?.tools ?? []).map(({ name }) => name);
}
export function generatePluginToken(): string {
  return randomBytes(32).toString('hex');
}
export interface SpawnAllOpts {
  plugins: InstalledPlugin[];
  host: PluginSubprocessOpts['host'];
  sandbox?: SandboxConfig;
}
export async function spawnAllPlugins(
  opts: SpawnAllOpts,
  failed: (name: string, reason: string) => void = (name, reason) =>
    void process.stderr.write(`[plugin ${name}] start failed: ${reason}\n`),
): Promise<PluginSubprocess[]> {
  const out: PluginSubprocess[] = [];
  for (const plugin of opts.plugins) {
    if (!plugin.enabled) continue;
    const sub = new PluginSubprocess({
      plugin,
      token: generatePluginToken(),
      host: opts.host,
      sandbox: opts.sandbox,
    });
    try {
      await sub.start();
      out.push(sub);
    } catch (error) {
      failed(plugin.manifest.name, (error as Error).message);
    }
  }
  return out;
}
export async function shutdownAllPlugins(handles: Array<{ stop(): Promise<void> }>): Promise<void> {
  const results = await Promise.allSettled(handles.map((h) => h.stop()));
  const errors = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (errors.length)
    throw new AggregateError(
      errors.map((r) => r.reason),
      'cleanup_incomplete: plugins',
    );
}
