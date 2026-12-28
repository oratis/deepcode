import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

/**
 * Where to look for a program that the user installed. An app that was opened
 * from the Dock doesn't have the PATH of a terminal.
 */
export function programPath(path = process.env.PATH ?? ''): string {
  return [
    ...path.split(delimiter).filter(Boolean),
    ...(process.platform === 'win32'
      ? []
      : [
          ...['/opt/homebrew/bin', '/usr/local/bin', '/opt/local/bin', '/usr/bin', '/snap/bin'],
          ...['/home/linuxbrew/.linuxbrew/bin', join(homedir(), '.local/bin')],
        ]),
  ].join(delimiter);
}
