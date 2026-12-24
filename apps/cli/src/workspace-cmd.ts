// `deepcode workspace create|list|status|archive|setup` — parallel workspaces.
// Docs: docs/workspaces.md

import {
  approveSetup,
  findRepository,
  PORT_BLOCK,
  reviewSetup,
  WorkspaceError,
  WorkspaceManager,
  type WorkspaceRecord,
} from '@deepcode/core';
import { sep } from 'node:path';
import type { Writable } from 'node:stream';
import { parseArgs } from 'node:util';

export interface WorkspaceCmdDeps {
  cwd: string;
  /** The DeepCode data directory. */
  directory: string;
  output?: Writable;
  errOutput?: Writable;
  json?: boolean;
}

const USAGE = `Usage:
  deepcode workspace create [<name>] [--from <ref>] [--branch <name>]
  deepcode workspace list [--all]
  deepcode workspace status [<id|name>]
  deepcode workspace archive <id|name>
  deepcode workspace setup [<id|name>] [--trust <hash>]
Add --json for machine-readable output.
`;

export async function runWorkspaceCommand(argv: string[], deps: WorkspaceCmdDeps): Promise<number> {
  const out = deps.output ?? process.stdout;
  const err = deps.errOutput ?? process.stderr;
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        json: { type: 'boolean' },
        all: { type: 'boolean' },
        from: { type: 'string' },
        branch: { type: 'string' },
        trust: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (error) {
    err.write(`${(error as Error).message}\n${USAGE}`);
    return 2;
  }
  const { values, positionals } = parsed;
  const [action = 'list', target, ...extra] = positionals;
  if (values.help) {
    out.write(USAGE);
    return 0;
  }
  const allowed: Record<string, string[]> = {
    create: ['from', 'branch'],
    list: ['all'],
    status: [],
    archive: [],
    setup: ['trust'],
  };
  const misplaced = Object.keys(values).find(
    (flag) => flag !== 'json' && !allowed[action]?.includes(flag),
  );
  if (
    !Object.hasOwn(allowed, action) ||
    misplaced ||
    extra.length ||
    (action === 'archive' && !target) ||
    (action === 'list' && target)
  ) {
    err.write(USAGE);
    return 2;
  }

  const json = values.json ?? deps.json ?? false;
  const print = (value: unknown, text: string) =>
    void out.write(json ? `${JSON.stringify(value, null, 2)}\n` : text);
  const manager = new WorkspaceManager(deps.directory);
  // Ctrl-C ends the checkout or setup script and leaves the record consistent.
  const stop = () => void manager.close();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    switch (action) {
      case 'create': {
        const created = await manager.create({
          source: deps.cwd,
          name: target,
          baseRef: values.from,
          branch: values.branch,
        });
        if (created.setup === 'running') err.write('Running the setup script…\n');
        const record = await manager.settled(created.id);
        print(record, describe(record));
        return report(record, manager, err);
      }
      case 'list': {
        const all = await manager.list();
        const shown = values.all ? all : all.filter(({ state }) => state !== 'archived');
        print(shown, listing(shown, all.length - shown.length));
        return 0;
      }
      case 'status': {
        const record = pick(await manager.list(), target, deps.cwd);
        const { dirtyFiles, ahead } = await manager.status(record.id);
        print(
          { ...record, dirtyFiles, ahead },
          `${describe(record)}  changes  ${dirtyFiles} uncommitted or untracked file(s), ${ahead} commit(s) since ${record.baseCommit.slice(0, 12)}\n`,
        );
        return 0;
      }
      case 'archive': {
        const record = pick(await manager.list(), target, deps.cwd);
        const result = await manager.archive(record.id);
        print(result, `Archived "${record.name}". Branch ${result.keptBranch} is kept.\n`);
        return 0;
      }
      default: {
        const record =
          target === undefined ? undefined : pick(await manager.list(), target, deps.cwd);
        const source = record?.source ?? (await findRepository(deps.cwd)).source;
        return await setup({ record, source, trust: values.trust, manager, deps, print, err });
      }
    }
  } catch (error) {
    if (!(error instanceof WorkspaceError)) throw error;
    err.write(`${error.message}\n`);
    return 1;
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}

/** Show the script; approve it with `--trust`; run it when a workspace is named. */
async function setup(args: {
  record?: WorkspaceRecord;
  source: string;
  trust?: string;
  manager: WorkspaceManager;
  deps: WorkspaceCmdDeps;
  print: (value: unknown, text: string) => void;
  err: Writable;
}): Promise<number> {
  const { record, source, trust, manager, deps, print, err } = args;
  const review = await reviewSetup(deps.directory, source);
  const { script } = review;
  if (trust !== undefined) {
    // Only what the user was shown: the hash must be of the text as it is now.
    if (trust !== script?.hash) {
      err.write('That is not the current setup script. Review it again, then use its hash.\n');
      return 2;
    }
    if (!script.directoryTrusted) {
      err.write(`Trust the repository first: run \`deepcode trust\` in ${source}\n`);
      return 2;
    }
    await approveSetup(deps.directory, source, review);
  }
  if (record && script) {
    const started = await manager.setup(record.id);
    if (started.setup === 'running') err.write('Running the setup script…\n');
    const settled = await manager.settled(record.id);
    print(settled, describe(settled));
    return report(settled, manager, err);
  }
  const approved = review.approved || trust !== undefined;
  print(
    { source, script: script && { ...script, approved } },
    script
      ? `Setup script from ${script.from} (${approved ? 'approved' : 'not approved'}):\n\n${visible(script.text)}\n\n${
          approved
            ? ''
            : `Approve exactly this text:  deepcode workspace setup --trust ${script.hash}\n`
        }`
      : `No setup script is configured for ${source}.\n`,
  );
  return 0;
}

function report(record: WorkspaceRecord, manager: WorkspaceManager, err: Writable): number {
  if (record.setup === 'awaiting-trust')
    err.write(
      'The setup script has not run: it needs your approval. See it with `deepcode workspace setup`.\n',
    );
  if (record.setup !== 'failed') return 0;
  err.write(
    `The setup script failed; the workspace is usable. Log: ${manager.setupLog(record.id)}\n`,
  );
  return 1;
}

function pick(
  records: WorkspaceRecord[],
  target: string | undefined,
  cwd: string,
): WorkspaceRecord {
  if (target === undefined) {
    const here = records.find(({ path }) => cwd === path || cwd.startsWith(path + sep));
    if (here) return here;
    throw new WorkspaceError('This folder is not in a workspace. Name one: see `workspace list`.');
  }
  const named = records.filter(({ name, state }) => name === target && state !== 'archived');
  const found = records.find(({ id }) => id === target) ?? named[0];
  if (!found) throw new WorkspaceError(`Workspace not found: ${target}`);
  if (found.id !== target && named.length > 1)
    throw new WorkspaceError(
      `Several workspaces are named "${target}". Use an ID: ${named.map(({ id }) => id).join(', ')}`,
    );
  return found;
}

function describe(record: WorkspaceRecord): string {
  const { port } = record;
  return [
    `${record.name} (${record.id}) — ${record.state}`,
    `  path     ${record.path}`,
    `  branch   ${record.branch}, from ${record.baseRef} at ${record.baseCommit.slice(0, 12)}`,
    ...(port ? [`  ports    ${port}-${port + PORT_BLOCK - 1}`] : []),
    ...(record.setup === 'none' ? [] : [`  setup    ${record.setup}`]),
    ...(record.error ? [`  note     ${visible(record.error)}`] : []),
    '',
  ].join('\n');
}

function listing(records: WorkspaceRecord[], hidden: number): string {
  const archived = hidden ? ` ${hidden} archived (--all shows them).` : '';
  if (!records.length) return `No workspaces.${archived}\n`;
  const rows = records.map(
    ({ id, state, name, branch, path }) =>
      `${id}  ${state.padEnd(12)}  ${name}  ${branch}\n${' '.repeat(21)}${path}\n`,
  );
  return `${rows.join('')}\n${records.length} workspace(s).${archived} Each is a full checkout; \`deepcode workspace archive\` removes one you no longer need.\n`;
}

/** Show control and invisible characters, so text cannot hide part of itself. */
function visible(text: string): string {
  return text.replace(/[^\P{C}\n\t]/gu, (char) => `\\u{${char.codePointAt(0)!.toString(16)}}`);
}
