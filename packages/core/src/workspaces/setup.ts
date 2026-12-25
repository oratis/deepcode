// The workspace setup script (`workspaces.setup`).
//
// Same rule as project command hooks, stored in the same file: the exact text
// is approved by hash, per repository, and only in a trusted directory. Any
// edit changes the hash and the script stops running until approved again.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import process from 'node:process';

import { HookTrustStore } from '../config/hook-trust.js';
import { loadSettings } from '../config/loader.js';
import { gateUntrustedSettings } from '../config/trust-gate.js';
import { DirectoryTrustStore } from '../config/trust-store.js';
import type { DeepCodeSettings, SandboxConfig } from '../config/types.js';
import { PROVIDERS } from '../providers/catalog.js';
import { denyAllNetwork, needsNetworkSandbox, wrapBashCommand } from '../sandbox/index.js';
import { gitSpawnEnv } from '../util/git-env.js';

export interface SetupReview {
  /** Settings in force for this repository, after the directory trust gate. */
  settings: DeepCodeSettings;
  /** Set when a script is configured, whether or not it may run. */
  script?: { text: string; hash: string; from: string; directoryTrusted: boolean };
  approved: boolean;
}

/** `source` is the repository root; `directory` the DeepCode data directory. */
export async function reviewSetup(directory: string, source: string): Promise<SetupReview> {
  const loaded = await loadSettings({ cwd: source, directory });
  const status = await new DirectoryTrustStore({ directory }).statusFor(source);
  const { settings } = gateUntrustedSettings(loaded, status);
  const text = loaded.merged.workspaces?.setup;
  if (typeof text !== 'string' || !text.trim()) return { settings, approved: false };

  const origin = loaded.provenance['/workspaces/setup'];
  const from = origin?.path ?? '';
  const directoryTrusted = status === 'trusted' || origin?.layer === 'user';
  // The whole digest: a repository author controls both the harmless text and
  // its replacement, so a truncated one would only be as good as its collisions.
  const hash = createHash('sha256').update(`workspace-setup\0${text}`).digest('hex');
  const entry = (await new HookTrustStore({ directory }).load()).directories[source]?.[hash];
  return {
    settings,
    script: { text, hash, from, directoryTrusted },
    approved: directoryTrusted && entry?.sourcePath === from,
  };
}

/** Record the user's approval of exactly the script in `review`. */
export async function approveSetup(
  directory: string,
  source: string,
  review: SetupReview,
): Promise<void> {
  if (!review.script) return;
  const store = new HookTrustStore({ directory });
  const state = await store.load();
  (state.directories[source] ??= {})[review.script.hash] = {
    trustedAt: new Date().toISOString(),
    sourcePath: review.script.from,
  };
  await store.save(state);
}

export interface RunSetupOptions {
  script: string;
  cwd: string;
  /** The `DEEPCODE_*` workspace variables. */
  env: Record<string, string>;
  /** Variables that hold a provider's key under a name from the settings. */
  keyNames?: string[];
  sandbox?: SandboxConfig;
  logPath: string;
  signal: AbortSignal;
  timeoutMs?: number;
}

const LOG_BYTES = 1024 * 1024;

/** Run the script in the sandbox. Resolves to an error message, or nothing. */
export async function runSetup(options: RunSetupOptions): Promise<string | undefined> {
  const { script, cwd, signal, timeoutMs = 15 * 60_000 } = options;
  const env: NodeJS.ProcessEnv = { ...gitSpawnEnv(), ...options.env };
  // Preparing a checkout never needs the model provider's key.
  for (const name of [
    'DEEPSEEK_AUTH_TOKEN',
    ...Object.values(PROVIDERS).map(({ apiKeyEnv }) => apiKeyEnv),
    ...(options.keyNames ?? []),
  ])
    delete env[name];

  // A per-domain allowlist needs a network helper only the Bash tool manages.
  // Without it the script gets no network, never more than was configured.
  const config =
    options.sandbox && needsNetworkSandbox(options.sandbox, process.platform)
      ? denyAllNetwork(options.sandbox)
      : options.sandbox;
  const wrapped = await wrapBashCommand({
    userCommand: script,
    cwd,
    config,
    defaultMode: 'workspace-write',
  });

  const chunks: Buffer[] = [];
  let held = 0;
  let dropped = false;
  const collect = (chunk: Buffer) => {
    chunks.push(chunk);
    held += chunk.length;
    while (held > LOG_BYTES && chunks.length > 1) {
      held -= chunks.shift()!.length;
      dropped = true;
    }
  };

  const failure = signal.aborted
    ? 'Setup was cancelled'
    : await new Promise<string | undefined>((resolve) => {
        const child = spawn(wrapped.command, wrapped.args, {
          cwd,
          env,
          detached: process.platform !== 'win32',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stopped: string | undefined;
        const killGroup = () => {
          try {
            if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGKILL');
            else child.kill('SIGKILL');
          } catch {
            // Already gone.
          }
        };
        const closePipes = () => {
          child.stdout.destroy();
          child.stderr.destroy();
        };
        const stop = (reason: string) => {
          stopped ??= reason;
          killGroup();
          closePipes();
        };
        const cancel = () => stop('Setup was cancelled');
        const timer = setTimeout(
          () => stop(`Setup did not finish within ${timeoutMs / 1000} s`),
          timeoutMs,
        );
        signal.addEventListener('abort', cancel, { once: true });
        const finish = (reason?: string) => {
          clearTimeout(timer);
          signal.removeEventListener('abort', cancel);
          resolve(reason);
        };
        child.stdout.on('data', collect);
        child.stderr.on('data', collect);
        child.on('error', (error) =>
          finish(`Setup could not start (${(error as NodeJS.ErrnoException).code ?? 'unknown'})`),
        );
        // Setup prepares the checkout; anything it left running stops with it.
        // A process that moved to another group may still hold the pipes.
        child.on('exit', () => {
          killGroup();
          setTimeout(closePipes, 1_000).unref();
        });
        child.on('close', (code) =>
          finish(
            stopped ?? (code === 0 ? undefined : `Setup exited with code ${code ?? 'unknown'}`),
          ),
        );
      });

  const inherited = { ...env };
  for (const name of Object.keys(options.env)) delete inherited[name];
  const output = redactEnvironment(Buffer.concat(chunks).toString('utf8'), inherited, dropped);
  await mkdir(dirname(options.logPath), { recursive: true, mode: 0o700 });
  await writeFile(
    options.logPath,
    `$ ${redactEnvironment(script, inherited)}\n${output}\n[${failure ?? 'Setup succeeded'}]\n`,
    { mode: 0o600 },
  );
  return failure;
}

/**
 * Replace every environment value with its variable name, line by line for
 * values that span several. Values under four characters stay: `1` and `en` are
 * not secrets, and replacing them would leave nothing readable.
 */
export function redactEnvironment(text: string, env: NodeJS.ProcessEnv, truncated = false): string {
  const names = new Map<string, string>();
  for (const [name, value = ''] of Object.entries(env))
    for (const line of value.split('\n')) if (line.trim().length >= 4) names.set(line.trim(), name);
  const values = [...names.keys()].sort((a, b) => b.length - a.length);
  if (!values.length) return text;
  const pattern = values.map((value) => value.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')).join('|');
  const redacted = text.replace(new RegExp(pattern, 'g'), (value) => `$${names.get(value)}`);
  // Output that lost its start may open with the tail of a value.
  return truncated ? `[earlier output dropped]\n${redacted.slice(values[0]!.length)}` : redacted;
}
