import { basename, dirname, relative, resolve } from 'node:path';

import { planRollbackOf } from '../changes/rollback.js';
import { evaluateContract } from '../config/contract-dispatch.js';
import { fileWriteDenial } from '../sandbox/file-policy.js';
import { SessionManager } from '../sessions/manager.js';
import type { ToolContext, ToolHandler, ToolResult } from '../types.js';

/** Compare-and-swap restore of exactly what one canonical turn changed. */
export const RestoreReviewActionTool: ToolHandler = {
  name: 'RestoreReviewAction',
  definition: {
    name: 'RestoreReviewAction',
    description:
      'Conflict-safely revert exactly what one prior review action turn changed. ' +
      'Use only when asked to revert that action. Refuses if any affected file changed afterward.',
    inputSchema: {
      type: 'object',
      properties: {
        action_turn_id: {
          type: 'string',
          description: 'Canonical turn id recorded by the review_action item.',
        },
      },
      required: ['action_turn_id'],
    },
  },
  async execute(input: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const actionTurnId = input.action_turn_id;
    if (typeof actionTurnId !== 'string' || !/^[a-zA-Z0-9._-]{1,200}$/.test(actionTurnId)) {
      return failure('action_turn_id is invalid');
    }
    if (!ctx.sessionDir) return failure('session snapshots are unavailable');

    try {
      const sessionDir = resolve(ctx.sessionDir);
      const root = dirname(sessionDir);
      const plan = await planRollbackOf({
        manager: new SessionManager({ root, journalRoot: root }),
        sessionId: basename(sessionDir),
        cwd: ctx.cwd,
        select: { turns: [actionTurnId] },
      });
      if (plan.gaps.length)
        return failure(
          `the action ran a command, and it isn't known what that changed: ${plan.gaps[0]}`,
        );
      const conflicts = plan.files.filter(({ conflict }) => conflict !== undefined);
      if (conflicts.length)
        return failure(
          `conflict: ${conflicts.map(({ path, conflict }) => `${path}: ${conflict}`).join('; ')}`,
        );
      if (!plan.files.length)
        return failure('this action changed no files, or they are already as they were before');
      const { files } = await plan.apply({
        turnId: ctx.turnId,
        tool: 'RestoreReviewAction',
        signal: ctx.signal,
        // The files are only known now, after dispatch. Restoring them must honor
        // the same path restrictions as an explicit Write call.
        authorize: async (absolutePath) => {
          const write = { file_path: absolutePath };
          const denial = await fileWriteDenial(
            'Write',
            write,
            ctx.cwd,
            ctx.sandboxConfig,
            ctx.sandboxDefaultMode,
          );
          if (denial) throw new Error(denial);
          const { verdict } = evaluateContract(ctx.contract, {
            tool: 'Write',
            input: write,
            cwd: ctx.cwd,
          });
          if (verdict === 'deny' || verdict === 'ask')
            throw new Error(
              `file contract restricts the restore target ${relative(ctx.cwd, absolutePath)}`,
            );
        },
      });
      return {
        content: `Restored review action ${actionTurnId}: ${files.join(', ')}`,
        data: { actionTurnId, files },
      };
    } catch (error) {
      return failure((error as Error).message);
    }
  },
};

function failure(message: string): ToolResult {
  return { content: `Error: ${message}`, isError: true };
}
