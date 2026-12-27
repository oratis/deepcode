// `deepcode requests [<session>] [<n>]` — what was sent to the model.
// Docs: docs/conversations.md

import {
  SessionManager,
  defaultSessionsDir,
  rebuildRequest,
  recordedSteps,
  type RecordedStep,
} from '@deepcode/core';
import type { Writable } from 'node:stream';

export interface RequestsCmdDeps {
  cwd: string;
  /** Where sessions live; overridden in tests. */
  sessionsRoot?: string;
  output?: Writable;
  errOutput?: Writable;
  json?: boolean;
}

export async function runRequestsCommand(args: string[], deps: RequestsCmdDeps): Promise<number> {
  const out = deps.output ?? process.stdout;
  const err = deps.errOutput ?? process.stderr;
  const sessions = new SessionManager({ root: deps.sessionsRoot ?? defaultSessionsDir() });
  const [given, number] = args;
  const id = given ?? (await sessions.list()).find(({ cwd }) => cwd === deps.cwd)?.id;
  if (id === undefined) {
    err.write('No session in this directory. Name one: deepcode requests <session> [<n>]\n');
    return 2;
  }

  let steps: RecordedStep[];
  try {
    const events = await sessions.journal(id).read();
    if (!events) throw new Error(`No session ${id}`);
    steps = recordedSteps(events);
  } catch (error) {
    err.write(`${(error as Error).message}\n`);
    return 1;
  }

  if (number !== undefined) {
    const step = steps[Number(number) - 1];
    if (!step) {
      err.write(`There is no request ${number}. Session ${id} has ${steps.length}.\n`);
      return 2;
    }
    try {
      out.write(
        `${JSON.stringify(await rebuildRequest(sessions.journal(id), step.seq), null, 2)}\n`,
      );
      return 0;
    } catch (error) {
      err.write(`Request ${number} cannot be read: ${(error as Error).message}\n`);
      return 1;
    }
  }
  if (deps.json) {
    out.write(`${JSON.stringify({ session: id, requests: steps }, null, 2)}\n`);
    return 0;
  }
  if (steps.length === 0) {
    out.write(`Session ${id} has no requests on record.\n`);
    return 0;
  }
  out.write(`Session ${id}\n`);
  for (const [index, { at, model, messages, outcome }] of steps.entries()) {
    const { usage, stopReason = 'no answer on record' } = outcome ?? {};
    const tokens = usage ? `, ${usage.inputTokens} → ${usage.outputTokens} tokens` : '';
    out.write(`${index + 1}  ${at}  ${model}  ${messages} messages${tokens}, ${stopReason}\n`);
  }
  return 0;
}
