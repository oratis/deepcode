import {
  AttentionQueue,
  SessionMessages,
  runWebHost,
  WorkspaceRequests,
  type RunWebHostOptions,
} from '@deepcode/app-server';
import { runtimePayments, WorkspaceManager } from '@deepcode/core';

import { resolveBuiltinSkillsDir } from './builtin-skills.js';

/** `deepcode web`: the sessions of this computer in a browser, until Ctrl+C. */
export async function runWebCommand(
  options: Pick<RunWebHostOptions, 'home' | 'cwd' | 'port' | 'signal'> & {
    output: NodeJS.WritableStream;
    errOutput: NodeJS.WritableStream;
  },
): Promise<number> {
  const { home, cwd, port, signal, output, errOutput } = options;
  try {
    await runWebHost({
      ...{ home, cwd, port, signal },
      profileId: 'web',
      workspaces: new WorkspaceRequests(new WorkspaceManager(home)),
      attention: AttentionQueue,
      messages: SessionMessages,
      payments: runtimePayments,
      builtinSkills: await resolveBuiltinSkillsDir(),
      onReady: (address) =>
        output.write(
          `DeepCode is open in the browser at\n\n  ${address}\n\n` +
            'Whoever has this address can do what you can do here. Keep it to yourself.\n' +
            'Ctrl+C closes it, and stops the turns that still run.\n',
        ),
    });
    return 0;
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException;
    errOutput.write(
      code === 'EADDRINUSE' ? `Port ${port} is in use. Choose another one.\n` : `${message}\n`,
    );
    return 1;
  }
}

/** Aborts at the first Ctrl+C. The second one ends the program at once. */
export function untilInterrupted(): AbortSignal {
  const controller = new AbortController();
  const stop = (): void => {
    if (controller.signal.aborted) process.exit(130);
    controller.abort();
  };
  for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(name, stop);
  return controller.signal;
}
