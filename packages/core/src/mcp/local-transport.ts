// An MCP server that runs on this computer, spoken to over its stdin and stdout.
// The SDK has a transport for that too, but it ends only the process it started.
// With `npx` that is a wrapper, and the server itself could go on.
// Decision: docs/adr/0011-session-mcp-connections.md

import { spawn, type ChildProcess } from 'node:child_process';
import process from 'node:process';

import { getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ReadBuffer, serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';

import { plainText } from '../util/terminal-text.js';
import { WATCH_PARENT } from '../util/watch-parent.js';

export interface LocalServer {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
}

/** How long a server has to end by itself once its input is closed. */
const CLOSE_GRACE_MS = 1_000;
/** Of what a server writes to stderr, this much of the end is kept. */
const MAX_OUTPUT_CHARS = 4_000;

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Not on Windows, which has no process groups. */
export class LocalServerTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  /** Why the process ended, if it has. */
  ended?: string;

  #child: ChildProcess | undefined;
  #errors = '';
  #allRead: Promise<void> | undefined;
  #closing: Promise<void> | undefined;
  readonly #received = new ReadBuffer();

  constructor(private readonly server: LocalServer) {}

  start(): Promise<void> {
    if (this.#child) throw new Error('This server was started before.');
    const { command, args = [], env, cwd } = this.server;
    const child = spawn('/bin/sh', ['-c', `${WATCH_PARENT}; exec "$0" "$@"`, command, ...args], {
      cwd,
      env: { ...getDefaultEnvironment(), ...env },
      stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
      detached: true,
    });
    this.#child = child;
    child.stdin!.on('error', (error) => this.onerror?.(error));
    child.stdio[3]!.on('error', () => undefined);
    child.stdout!.on('data', (chunk: Buffer) => this.#read(chunk));
    child.stderr!.setEncoding('utf8').on('data', (text: string) => {
      this.#errors = (this.#errors + text).slice(-MAX_OUTPUT_CHARS);
    });
    this.#allRead = new Promise((resolve) => child.once('close', () => resolve()));
    child.once('exit', (code, signal) => {
      this.ended = signal ? `was ended by ${signal}` : `ended with exit code ${code}`;
      // Whatever it started has nobody to talk to any more.
      void this.close().catch((error: Error) => this.onerror?.(error));
    });
    return new Promise((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', reject);
    });
  }

  /** The end of what the server wrote to stderr. */
  get output(): string {
    return plainText(this.#errors).trim();
  }

  #read(chunk: Buffer): void {
    try {
      this.#received.append(chunk);
      for (let message; (message = this.#received.readMessage());) this.onmessage?.(message);
    } catch (error) {
      this.onerror?.(error as Error);
    }
  }

  send(message: JSONRPCMessage): Promise<void> {
    const stdin = this.#child?.stdin;
    if (!stdin?.writable || this.#closing) return Promise.reject(new Error('Not connected'));
    return new Promise((resolve) => {
      if (stdin.write(serializeMessage(message))) resolve();
      else stdin.once('drain', resolve);
    });
  }

  /** Done when no process of the server is left. */
  close(graceMs = CLOSE_GRACE_MS): Promise<void> {
    this.#closing ??= this.#stop(graceMs).finally(() => {
      this.#received.clear();
      this.onclose?.();
    });
    return this.#closing;
  }

  async #stop(graceMs: number): Promise<void> {
    const child = this.#child;
    if (child?.pid === undefined) return;
    const signal = (name: NodeJS.Signals | 0): boolean => {
      try {
        return process.kill(-child.pid!, name);
      } catch {
        return false;
      }
    };
    // Descriptor 3 stays open for now: closing it ends the group right away.
    child.stdin!.end();
    const until = async (done: () => boolean, ms: number): Promise<void> => {
      for (const end = Date.now() + ms; !done() && Date.now() < end;) await delay(10);
    };
    await until(() => child.exitCode !== null || child.signalCode !== null, graceMs);
    signal('SIGTERM');
    child.stdio[3]!.destroy();
    await until(() => !signal(0), graceMs);
    signal('SIGKILL');
    await until(() => !signal(0), 1_000);
    if (signal(0)) throw new Error('cleanup_incomplete: an MCP server did not end');
    // Its last words may say why it ended.
    await Promise.race([this.#allRead, delay(200)]);
  }
}
