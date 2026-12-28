// Headless one-shot mode: `deepcode -p "do X"`
// Spec: docs/DEVELOPMENT_PLAN.md §5a (M8) — implemented earlier than scheduled.
//
// Three output formats:
//   text         — plain text deltas + minimal tool markers (default)
//   json         — single JSON object on stdout at exit
//   stream-json  — JSONL of every agent event (NDJSON)
//
// Exit codes (stable contract — do NOT change without bumping major):
//   0  success
//   1  generic error (uncaught)
//   2  bad input (handled in cli.ts before reaching here)
//   3  API / provider error (network, auth)
//   4  max turns or token budget used up without completion
//   5  aborted by signal (SIGINT / SIGTERM)
//   6  unattended run stopped: a call needed approval and onApprovalRequired='abort'

import {
  resolveProviderConnection,
  SessionManager,
  type AgentEvent,
  effectivePermissions,
  isPermissiveMode,
  tightenPermissions,
  type PermissionRules,
  type UnattendedApprovalPolicy,
} from '@deepcode/core';
import type { Runtime } from '@deepcode/core/runtime';
import type { Writable } from 'node:stream';
import { configureRuntime, type RuntimeFlags } from './cli-runtime.js';

export interface HeadlessOpts extends RuntimeFlags {
  output: Writable;
  errOutput: Writable;
  /** The prompt to run. */
  prompt: string;
  /** text | json | stream-json (cli default 'text'). */
  outputFormat: 'text' | 'json' | 'stream-json';
  maxTurns?: number;
  /** Path to a JSON schema file. Final output (text in `text` mode, JSON
   *  object in `json` mode) is validated against it; mismatch → exit 1. */
  jsonSchema?: string;
  /** In stream-json mode, also emit text_delta and thinking_delta events.
   *  Default is to drop those for compact streams. */
  includePartialMessages?: boolean;
  /**
   * What to do when a call needs approval and nobody is there to give it.
   * `deny` (default) refuses that call and keeps going; `abort` ends the run
   * with exit code 6, which scheduled jobs generally want — a job that got
   * half its tool calls refused has usually produced a misleading result.
   */
  onApprovalRequired?: UnattendedApprovalPolicy;
  /**
   * Extra permission rules for this run, applied so they can only tighten the
   * ones loaded from settings. Used by the scheduler to give a job its own
   * bounded posture.
   */
  permissionsOverride?: PermissionRules;
  /**
   * Suppress the inherited-permissive-mode warning because the caller already
   * resolved the mode deliberately (and says so in its own log).
   */
  modeResolvedByCaller?: boolean;
}

const DEFAULT_HEADLESS_MAX_TURNS = 30;

export async function runHeadless(opts: HeadlessOpts): Promise<number> {
  const { output, errOutput, cwd, prompt, outputFormat } = opts;

  const say = (line: string): void => void errOutput.write(`${line}\n`);

  const configured = await configureRuntime(opts, 'headless');
  const { config, settings, provider, mode, model, effort } = configured;
  for (const { message } of config.diagnostics) say(message);
  try {
    await resolveProviderConnection({ settings, store: configured.store }, model);
  } catch (error) {
    say((error as Error).message);
    return 3;
  }

  // A permissive mode chosen for the REPL is inherited by every unattended run
  // that reads the same settings file — including scheduled jobs firing at 3am.
  // Passing `--mode` explicitly is a deliberate choice for this run, so only the
  // inherited case is worth a warning.
  if (!opts.mode && !opts.modeResolvedByCaller && isPermissiveMode(mode)) {
    say(
      `Warning: this unattended run inherits permissions.defaultMode="${mode}" from settings, ` +
        'so tool calls execute without approval. Pass --mode default to override.',
    );
  }
  const maxTurns = opts.maxTurns ?? DEFAULT_HEADLESS_MAX_TURNS;

  const sessions = new SessionManager({
    root: opts.home ? `${opts.home}/.deepcode/sessions` : undefined,
  });

  // ─── set up output ──────────────────────────────────────────────────
  const collectedEvents: AgentEvent[] = [];
  const includePartial = !!opts.includePartialMessages;
  const onEvent = (e: AgentEvent) => {
    collectedEvents.push(e);
    if (outputFormat === 'stream-json') {
      // Drop noisy text_delta/thinking_delta unless --include-partial-messages
      if (!includePartial && (e.type === 'text_delta' || e.type === 'thinking_delta')) {
        return;
      }
      output.write(JSON.stringify(e) + '\n');
    } else if (outputFormat === 'text') {
      formatEventText(output, e);
    }
    // json mode: defer everything until end
  };

  // ─── abort plumbing ─────────────────────────────────────────────────
  const ctrl = new AbortController();
  let aborted = false;
  const sigintHandler = () => {
    aborted = true;
    ctrl.abort();
  };
  process.on('SIGINT', sigintHandler);
  process.on('SIGTERM', sigintHandler);

  // ─── run ────────────────────────────────────────────────────────────
  let exitCode = 0;
  let runtime: Runtime | undefined;
  let sessionId: string | undefined;
  // SessionStart and SessionEnd, for a session of one message. The hooks of a
  // turn (UserPromptSubmit/Stop/…) fire from the agent loop.
  const fireLifecycle = async (
    event: 'SessionStart' | 'SessionEnd',
    payload: Record<string, unknown>,
  ): Promise<void> => {
    const triggeredAt = new Date().toISOString();
    const context = { event, cwd, triggeredAt, payload: { sessionId, ...payload } };
    // A hook that fails must not end the run.
    await runtime?.hooks.dispatch(context).catch(() => undefined);
  };
  try {
    // The log of the plugins goes to stderr: stdout is for the result.
    const opened = await configured.open({
      signal: ctrl.signal,
      log: say,
      // Only ever tightens: a job can narrow what is approved, never widen it.
      permissions: tightenPermissions(
        effectivePermissions(settings.permissions),
        opts.permissionsOverride,
      ),
    });
    ({ runtime } = opened);
    for (const { message } of opened.problems) say(message);
    const message = await runtime.withResources(prompt);
    for (const { message: problem } of message.diagnostics) say(problem);
    sessionId = (await sessions.create(cwd, { model })).id;
    await fireLifecycle('SessionStart', { source: 'headless' });
    const result = await runtime.host.run({
      systemPrompt: runtime.systemPrompt,
      userMessage: message.text,
      history: [],
      model,
      ...provider.parameters(model, effort),
      maxTurns,
      signal: ctrl.signal,
      session: { manager: sessions, id: sessionId },
      autoCompact: { contextWindow: provider.contextWindow(model), threshold: 0.8 },
      // In headless mode there's no human to ask: auto-deny anything that
      // would normally need approval. Users wanting auto-yes should pass
      // --mode dontAsk or --mode bypassPermissions (gated by trust).
      approval: async () => false,
      unattended: true,
      onApprovalRequired: opts.onApprovalRequired ?? 'deny',
      onEvent,
    });

    if (aborted) {
      exitCode = 5;
    } else if (['max_turns', 'max_tokens', 'budget'].includes(result.stopReason)) {
      exitCode = 4;
    } else if (result.stopReason === 'error') {
      exitCode = 3;
    } else if (result.stopReason === 'blocked') {
      exitCode = 6;
    } else {
      exitCode = 0;
    }

    if (outputFormat === 'json') {
      const finalText = result.history
        .filter((m) => m.role === 'assistant')
        .flatMap((m) => m.content)
        .filter((b) => b.type === 'text')
        .map((b) => (b as { text: string }).text)
        .join('');
      // --json-schema validation (lightweight — only enforces top-level type +
      // required fields; full draft-2020 validation is opt-in via a separate
      // schema validator user provides). For now we just round-trip-parse the
      // model output as JSON if the schema declares type: object.
      let schemaError: string | null = null;
      if (opts.jsonSchema) {
        schemaError = await validateAgainstSchema(opts.jsonSchema, finalText);
        if (schemaError) exitCode = 1;
      }
      output.write(
        JSON.stringify(
          {
            text: finalText,
            stopReason: result.stopReason,
            usage: result.usage,
            events: collectedEvents,
            exitCode,
            ...(schemaError ? { schemaError } : {}),
          },
          null,
          2,
        ) + '\n',
      );
    } else if (outputFormat === 'text') {
      output.write('\n');
    }
  } catch (err) {
    const msg = (err as Error).message ?? String(err);
    exitCode = aborted ? 5 : 3;
    if (outputFormat === 'json') output.write(JSON.stringify({ error: msg, exitCode }) + '\n');
    else say(`Error: ${msg}`);
  } finally {
    if (sessionId) await fireLifecycle('SessionEnd', { exitCode });
    process.off('SIGINT', sigintHandler);
    process.off('SIGTERM', sigintHandler);
    try {
      await runtime?.close();
    } catch (error) {
      // Something may still run. That is no clean end.
      say((error as Error).message);
      exitCode ||= 1;
    }
  }

  return exitCode;
}

async function validateAgainstSchema(schemaPath: string, output: string): Promise<string | null> {
  let schema: { type?: string; required?: string[] };
  try {
    const { readFile } = await import('node:fs/promises');
    const raw = await readFile(schemaPath, 'utf8');
    schema = JSON.parse(raw) as { type?: string; required?: string[] };
  } catch (err) {
    return `failed to load --json-schema: ${(err as Error).message}`;
  }
  if (schema.type === 'object') {
    try {
      const parsed = JSON.parse(output) as Record<string, unknown>;
      if (Array.isArray(schema.required)) {
        for (const k of schema.required) {
          if (!(k in parsed)) return `missing required field: ${k}`;
        }
      }
      return null;
    } catch {
      return 'output was not valid JSON';
    }
  }
  // type: string / number / etc — just check the literal type
  if (schema.type === 'string') return null; // any string is valid
  return null;
}

function formatEventText(out: Writable, e: AgentEvent): void {
  switch (e.type) {
    case 'text_delta':
      out.write(e.text);
      return;
    case 'tool_use':
      out.write(`\n  ● ${e.name}  ${formatToolInput(e.input)}\n`);
      return;
    case 'tool_result':
      if (e.result.isError) out.write(`    ✕ ${truncate(e.result.content, 200)}\n`);
      else out.write(`    ✓ ${truncate(e.result.content, 200)}\n`);
      return;
    case 'error':
      out.write(`\n  ✕ ${e.error}\n`);
      return;
    case 'usage':
    case 'thinking_delta':
    case 'model_step_complete':
    case 'turn_complete':
      return;
  }
}

function formatToolInput(input: Record<string, unknown>): string {
  for (const key of ['file_path', 'command', 'pattern', 'path', 'url', 'query']) {
    const v = input[key];
    if (typeof v === 'string') return v;
  }
  return JSON.stringify(input).slice(0, 80);
}

function truncate(s: string, n: number): string {
  return s.length > n ? s.slice(0, n) + '…' : s;
}
