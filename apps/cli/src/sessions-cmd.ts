// `deepcode sessions` — which sessions there are, and whether each can go on.
// Docs: docs/conversations.md

import {
  SessionManager,
  defaultSessionsDir,
  inspectSession,
  inspectSessions,
  planImport,
  type SessionReport,
} from '@deepcode/core';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Writable } from 'node:stream';

export interface SessionsCmdDeps {
  /** Where sessions live; overridden in tests. */
  sessionsRoot?: string;
  output: Writable;
  errOutput: Writable;
  json?: boolean;
}

const USAGE = `Usage:
  deepcode sessions [check] [<session>]         Read all of them, or one, and say how each is
  deepcode sessions import <session> [--dry-run]  Take one over from DeepCode 0.4 or earlier
`;

const STATES: Record<SessionReport['state'], string> = {
  ready: 'ready',
  old: 'from an older DeepCode',
  'view-only': 'can only be read',
  unreadable: 'CANNOT BE READ',
};

export async function runSessionsCommand(args: string[], deps: SessionsCmdDeps): Promise<number> {
  const root = deps.sessionsRoot ?? defaultSessionsDir();
  const manager = new SessionManager({ root });
  const dryRun = args.includes('--dry-run');
  const [command = 'check', id, ...rest] = args.filter((arg) => arg !== '--dry-run');
  if (command === 'import' && id && !rest.length) return importOne(manager, id, dryRun, deps);
  if (command !== 'check' || rest.length || dryRun) {
    deps.errOutput.write(USAGE);
    return 2;
  }

  const reports = id
    ? [await inspectSession(manager, id)].filter((report) => report !== undefined)
    : await inspectSessions(manager, join(dirname(root), 'threads-v1'));
  if (id && !reports.length) {
    deps.errOutput.write(`No session ${id}\n`);
    return 1;
  }
  if (deps.json) deps.output.write(`${JSON.stringify({ sessions: reports }, null, 2)}\n`);
  else print(reports, deps.output);
  return reports.some(({ state }) => state === 'unreadable') ? 1 : 0;
}

function print(reports: SessionReport[], out: Writable): void {
  for (const report of reports) {
    const { id, state, title, updatedAt, messages, imported, missing, problem } = report;
    const facts = [
      STATES[state],
      ...(messages === undefined ? [] : [`${messages} messages`]),
      ...(updatedAt ? [updatedAt.slice(0, 16).replace('T', ' ')] : []),
    ];
    out.write(`${id}  ${title?.trim() || '(no title)'}\n    ${facts.join(', ')}\n`);
    if (imported)
      out.write(
        {
          unchanged: '    Imported. The old files are as they were.\n',
          changed: '    Imported. An older DeepCode went on with the old files since then.\n',
          gone: '    Imported. The old files are gone.\n',
        }[imported.since],
      );
    if (missing)
      out.write(`    Taken over with the next message, without: ${missing.join(', ')}\n`);
    if (problem) out.write(`    ${problem}\n`);
  }
  const count = (state: SessionReport['state']) =>
    reports.filter((report) => report.state === state).length;
  const others = (['old', 'view-only', 'unreadable'] as const)
    .filter((state) => count(state))
    .map((state) => `${count(state)} ${STATES[state]}`);
  out.write(`${[`${reports.length} sessions, ${count('ready')} ready`, ...others].join(', ')}\n`);
}

async function importOne(
  manager: SessionManager,
  id: string,
  dryRun: boolean,
  { output, errOutput, json }: SessionsCmdDeps,
): Promise<number> {
  try {
    if (await manager.journal(id).read()) {
      output.write(json ? '{"imported":false}\n' : `Session ${id} is already in the new format.\n`);
      return 0;
    }
    const plan = await planImport(manager.root, manager.journal(id));
    if (!plan) throw new Error(`No session ${id}`);
    const { source, format, missing, messages, resources } = plan;
    const target = manager.journal(id).directory;
    if (!dryRun) {
      await manager.withWriter(id, async () => undefined);
      // What was written, and not what was meant to be.
      const now = await inspectSession(manager, id);
      const stored = await manager.load(id);
      const copies = await Promise.all(
        resources.map(async ([path, bytes]) => (await readFile(join(target, path))).equals(bytes)),
      );
      if (
        copies.includes(false) ||
        now?.state !== 'ready' ||
        now.imported?.since !== 'unchanged' ||
        now.imported.sha256 !== source.sha256 ||
        JSON.stringify(stored?.messages) !== JSON.stringify(messages)
      )
        throw new Error('The import does not match the old files. They are as they were.');
    }
    if (json) {
      const about = { imported: !dryRun, id, format, source, target, missing };
      output.write(
        `${JSON.stringify({ ...about, messages: messages.length, files: resources.length }, null, 2)}\n`,
      );
      return 0;
    }
    output.write(
      [
        `${dryRun ? 'Would import' : 'Imported'} session ${id}`,
        `  from     ${manager.root}: ${source.files.length} files, ${source.bytes} bytes, ${format}`,
        `  sha256   ${source.sha256}`,
        `  to       ${target}`,
        `  brings   ${messages.length} messages, ${resources.length} other files`,
        `  without  ${missing.join(', ')}: the old files have none`,
        dryRun
          ? 'Nothing was written.'
          : 'Read back and compared. The old files stay, and DeepCode 0.4 still opens them, without what is said from now on.',
        '',
      ].join('\n'),
    );
    return 0;
  } catch (error) {
    errOutput.write(`${(error as Error).message}\n`);
    return 1;
  }
}
