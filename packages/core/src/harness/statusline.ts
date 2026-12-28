// A line of the user's own above the prompt: `statusLine` in the settings names
// a command, which gets the session as JSON and answers with a line of text.
// One from a folder that is not trusted never gets here (config/trust-gate.ts).

import type { StatusLineConfig } from '../config/types.js';
import { runCommand } from '../hooks/dispatcher.js';
import { visibleLine } from '../util/visible.js';

/** The names are those of Claude Code, so a script for one works for both. */
export interface StatusLinePayload {
  session_id: string;
  model: string;
  cwd: string;
  mode: string;
  effort: string;
  version: string;
  output_style?: string;
}

/** The prompt waits for it. */
const TIMEOUT_MS = 2000;
const MAX_LENGTH = 200;
// eslint-disable-next-line no-control-regex
const COLORS = /\u001b\[[\d;]*m/g;

/** The first line it says, without colors. Nothing if it fails or takes too long. */
export async function runStatusLine(
  config: StatusLineConfig | undefined,
  payload: StatusLinePayload,
): Promise<string> {
  if (config?.type !== 'command' || !config.command) return '';
  const { stdout, exitCode } = await runCommand({
    command: config.command,
    cwd: payload.cwd,
    env: process.env,
    timeoutMs: TIMEOUT_MS,
    stdin: JSON.stringify(payload),
  });
  if (exitCode !== 0) return '';
  const line = stdout.replace(COLORS, '').trim().split(/\r?\n/, 1)[0]!;
  // A branch or a file name in it can have any characters.
  return visibleLine([...line].slice(0, MAX_LENGTH).join(''));
}
