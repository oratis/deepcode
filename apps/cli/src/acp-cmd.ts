import type { Readable } from 'node:stream';

import { runAcpAgent, type RunAcpAgentOptions } from '@deepcode/app-server';
import { runtimePayments, VERSION } from '@deepcode/core';

import { resolveBuiltinSkillsDir } from './builtin-skills.js';

/** `deepcode acp`: an agent for editors, until they close it. */
export async function runAcpCommand(
  options: Pick<RunAcpAgentOptions, 'home' | 'signal' | 'output'> & {
    input: Readable & { isTTY?: boolean };
    errOutput: NodeJS.WritableStream;
  },
): Promise<number> {
  const { home, signal, input, output, errOutput } = options;
  if (input.isTTY)
    errOutput.write('This is for editors, which start it themselves. See docs/acp.md.\n');
  if (output === process.stdout) {
    // A line that is not a message would end the conversation with some editors.
    const aside = console.error.bind(console);
    Object.assign(console, { log: aside, info: aside, debug: aside });
  }
  await runAcpAgent({
    ...{ home, signal, input, output, version: VERSION },
    payments: runtimePayments,
    builtinSkills: await resolveBuiltinSkillsDir(),
  });
  return 0;
}
