// The REPL's approval prompt.

import {
  appendAllowMatcher,
  isAlwaysConfirmed,
  settingsPaths,
  type ApprovalCallback,
} from '@deepcode/core';
import { readFile } from 'node:fs/promises';
import type { Writable } from 'node:stream';
import { renderApprovalPreview, type Palette } from './render.js';

export interface ApprovalPromptDeps {
  output: Writable;
  palette: Palette;
  cwd: string;
  question: (text: string) => Promise<string>;
}

export function approvalPrompt(deps: ApprovalPromptDeps): ApprovalCallback {
  const { output, palette, cwd, question } = deps;
  return async (toolName, input, verdict) => {
    const once = isAlwaysConfirmed(toolName);
    // For those the reason is the whole decision, so it is not dimmed.
    const reason = once ? verdict.reason : palette.dim(verdict.reason);
    output.write(`\n  ${palette.yellow('⏸')} Approve ${palette.bold(toolName)}?  ${reason}\n`);
    // Show what is about to happen. A Write gets diffed against the file on
    // disk when it already exists, so an overwrite doesn't look like a
    // creation.
    let existing: string | undefined;
    if (toolName === 'Write' && typeof input.file_path === 'string') {
      try {
        existing = await readFile(input.file_path, 'utf8');
      } catch {
        /* new file — no baseline */
      }
    }
    output.write(renderApprovalPreview(toolName, input, palette, existing));
    const answer = (await question(once ? '     [y]es / [n]o: ' : '     [y]es / [n]o / [a]lways: '))
      .trim()
      .toLowerCase();
    if (answer === 'a' || answer === 'always') {
      // Never stored for an action that has to be confirmed every time.
      if (once) return 'always';
      // Persist a bare-tool matcher to project-local settings so the next
      // run of this tool from this project skips the prompt.
      try {
        const { localPath } = settingsPaths({ cwd });
        await appendAllowMatcher(localPath, toolName);
        output.write(`     ✓ Added "${toolName}" to ${localPath} permissions.alwaysAllow\n`);
      } catch (err) {
        output.write(`     ⚠ Could not persist always-allow: ${(err as Error).message}\n`);
      }
      return 'always';
    }
    return answer === 'y' || answer === 'yes';
  };
}
