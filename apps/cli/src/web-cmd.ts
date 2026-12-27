import {
  AttentionQueue,
  PAIRING_MS,
  SessionMessages,
  runWebHost,
  WebDevices,
  WorkspaceRequests,
  type RemoteAnswer,
  type RunWebHostOptions,
} from '@deepcode/app-server';
import { runtimePayments, WorkspaceManager } from '@deepcode/core';

import { resolveBuiltinSkillsDir } from './builtin-skills.js';
import { qrCode, qrText } from './qr.js';

type Output = NodeJS.WritableStream & { isTTY?: boolean; columns?: number };

export interface WebCommandOptions extends Pick<
  RunWebHostOptions,
  'home' | 'cwd' | 'port' | 'signal'
> {
  /** What follows `web`. */
  command?: readonly string[];
  /** The name of a tunnel that leads here. */
  remote?: string;
  output: Output;
  errOutput: NodeJS.WritableStream;
}

/** `deepcode web`, and what belongs to it. */
export async function runWebCommand(options: WebCommandOptions): Promise<number> {
  const { command: [action, id] = [], port, errOutput } = options;
  try {
    if (action === undefined) return await serve(options);
    if (action === 'pair') return await pair(options);
    if (action === 'devices') return await list(options);
    if (action === 'forget') return await forget(options, id);
    errOutput.write('Usage: deepcode web [pair | devices | forget <id>|all]\n');
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException;
    errOutput.write(
      code === 'EADDRINUSE' ? `Port ${port} is in use. Choose another one.\n` : `${message}\n`,
    );
  }
  return 1;
}

/** The sessions of this computer in a browser, until Ctrl+C. */
async function serve(options: WebCommandOptions): Promise<number> {
  const { home, cwd, port, remote: name, signal, output, errOutput } = options;
  if (name && !port) {
    errOutput.write('--remote needs --port <n>: your tunnel has to lead to the same port.\n');
    return 1;
  }
  const devices = new WebDevices(home);
  const note = (text: string): void => {
    output.write(`${new Date().toLocaleTimeString()}  ${text}\n`);
  };
  // Before anything listens: a damaged list of devices must not go unnoticed.
  const invitation = name && (await invitationFor(devices, name, output));
  await runWebHost({
    ...{ home, cwd, port, signal },
    profileId: 'web',
    workspaces: new WorkspaceRequests(new WorkspaceManager(home)),
    attention: AttentionQueue,
    messages: SessionMessages,
    payments: runtimePayments,
    builtinSkills: await resolveBuiltinSkillsDir(),
    remote: name
      ? {
          ...{ devices, name },
          onPaired: (device) => note(`Paired: ${device.name} (${device.id})`),
          onAnswer: (device, answer) => note(`${device.name} ${said(answer)}`),
        }
      : undefined,
    onReady: (address) =>
      output.write(
        `DeepCode is open in the browser at\n\n  ${address}\n\n` +
          'Whoever has this address can do what you can do here. Keep it to yourself.\n\n' +
          (invitation
            ? `Your tunnel has to lead https://${name} to http://127.0.0.1:${port}.\n${invitation}\n`
            : '') +
          'Ctrl+C closes it, and stops the turns that still run.\n',
      ),
  });
  return 0;
}

async function invitationFor(devices: WebDevices, name: string, output: Output): Promise<string> {
  await devices.open(name);
  const paired = await devices.list();
  if (!paired.length) return invite(devices, name, output);
  const names = paired.map((one) => one.name).join(', ');
  return `Paired devices: ${names}. Another one: deepcode web pair\n`;
}

async function pair({ home, remote, output, errOutput }: WebCommandOptions): Promise<number> {
  const devices = new WebDevices(home);
  const name = remote ?? (await devices.name());
  if (!name) {
    errOutput.write('First start it for other devices: deepcode web --port <n> --remote <name>\n');
    return 1;
  }
  output.write(await invite(devices, name, output));
  return 0;
}

/** Whoever opens this link first can pair. */
async function invite(devices: WebDevices, name: string, output: Output): Promise<string> {
  const link = `https://${name}/#pair=${await devices.offer()}`;
  const code = output.isTTY ? qrCode(link) : undefined;
  const fits = code && code.length + 8 <= (output.columns ?? 80);
  return (
    `Open this on the phone within ${PAIRING_MS / 60_000} minutes. It works once.\n\n` +
    `${fits ? `${qrText(code)}\n\n` : ''}  ${link}\n\n` +
    'That phone can then answer what your sessions ask, and stop them. Nothing else.\n'
  );
}

async function list({ home, output }: WebCommandOptions): Promise<number> {
  const devices = await new WebDevices(home).list();
  const day = (time: string): string => time.slice(0, 10);
  for (const { id, name, pairedAt, usedAt } of devices)
    output.write(`${id}  ${name}  paired ${day(pairedAt)}, last used ${day(usedAt)}\n`);
  if (!devices.length) output.write('No devices are paired.\n');
  return 0;
}

async function forget(
  { home, output, errOutput }: WebCommandOptions,
  id: string | undefined,
): Promise<number> {
  if (!id) {
    errOutput.write('Which one? deepcode web forget <id>, or: deepcode web forget all\n');
    return 1;
  }
  const gone = await new WebDevices(home).forget(id);
  if (!gone.length && id !== 'all') {
    errOutput.write(`No device has the id ${id}. See: deepcode web devices\n`);
    return 1;
  }
  for (const { name } of gone) output.write(`${name} can't get in any more.\n`);
  if (!gone.length) output.write('No devices are paired.\n');
  return 0;
}

function said({ what, toolName, threadId }: RemoteAnswer): string {
  const about = {
    allowed: `allowed ${toolName} once`,
    denied: `denied ${toolName}`,
    answered: 'answered a question',
    stopped: 'stopped the turn',
  }[what];
  return `${about} (session ${threadId})`;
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
