// `deepcode plugins …` — what is installed, and changing it.
// Installing shows what the plugin can do and asks. Decision:
// docs/adr/0019-plugin-installation.md

import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import type { Writable } from 'node:stream';
import {
  describePermission,
  discoverPlugins,
  loadSettings,
  loadTrustState,
  pluginSource,
  preparePlugin,
  rollbackPlugin,
  uninstallPlugin,
  VERSION,
  type PluginCandidate,
  type PluginPermission,
} from '@deepcode/core';
import { newPlugin, tryPlugin } from './plugin-dev.js';
import { visible, visibleLine } from './visible.js';

export interface PluginsCmdDeps {
  cwd: string;
  home?: string;
  output?: Writable;
  errOutput?: Writable;
  /** Emit machine-readable JSON instead of the human table. */
  json?: boolean;
  /** Ask the user; anything but yes is no. By default on the terminal, if there is one. */
  confirm?: (question: string) => Promise<boolean>;
}

const USAGE = `Usage: deepcode plugins <command>

  list [--json]            What is installed (default)
  inspect <spec> [--json]  What a plugin can do, without installing it
  install <spec> [--yes]   Show that, ask, and install it
  update <name> [--yes]    The same with the newest version from where it came
  rollback <name>          Back to the version before
  uninstall <name>         Remove it

To write one:
  new <folder>             Start with a plugin that has one tool
  test <folder>            Check it, and load its program as a session would
  test <folder> <tool> ['<input as JSON>']
                           Call one of its tools here, without a model

<spec> is gh:owner/repo[@tag], <package>[@version]@npm or a folder.
`;

export async function runPluginsCommand(args: string[], deps: PluginsCmdDeps): Promise<number> {
  const out = deps.output ?? process.stdout;
  const err = deps.errOutput ?? process.stderr;
  const { home } = deps;
  const flags = args.filter((arg) => arg.startsWith('-'));
  const [command = 'list', target, ...more] = args.filter((arg) => !arg.startsWith('-'));
  const known = ['list', 'inspect', 'install', 'update', 'rollback', 'uninstall', 'remove'];
  known.push('new', 'test');
  const most = command === 'test' ? 2 : 0;
  if (!known.includes(command) || more.length > most || (command !== 'list' && !target)) {
    (known.includes(command) ? err : out).write(USAGE);
    return 2;
  }
  const yes = flags.some((flag) => flag === '--yes' || flag === '-y');
  const json = deps.json || flags.includes('--json');

  if (command === 'list') return list(deps, json, out);
  const failed = (what: string, error: unknown): number => {
    err.write(`${what} failed: ${visibleLine((error as Error).message)}\n`);
    return 1;
  };
  try {
    switch (command) {
      case 'new': {
        const path = visibleLine(await newPlugin(deps.cwd, target!));
        out.write(`✓ Wrote a plugin to ${path}\n  Try it: deepcode plugins test ${target}\n`);
        return 0;
      }
      case 'rollback': {
        const { from, to } = await rollbackPlugin(target!, { home });
        out.write(`✓ ${target} is back from ${from} to ${to}.\n`);
        return 0;
      }
      case 'uninstall':
      case 'remove': {
        const removed = await uninstallPlugin(target!, home);
        const name = visibleLine(target!);
        out.write(removed ? `✓ Uninstalled ${name}.\n` : `No plugin named "${name}".\n`);
        return removed ? 0 : 1;
      }
    }
  } catch (error) {
    return failed({ new: 'New', rollback: 'Rollback' }[command] ?? 'Uninstall', error);
  }

  let spec = target!;
  if (command === 'update') {
    const { known: installed, source } = await pluginSource(target!, { home });
    if (!source) {
      const why = installed
        ? 'It is not known where it came from. Install it again from there: deepcode plugins install <spec>'
        : `No plugin named "${visibleLine(target!)}".`;
      return failed('Update', new Error(why));
    }
    spec = source;
  }
  if (command === 'test') spec = resolve(deps.cwd, spec);
  const what = { inspect: 'Inspect', install: 'Install', update: 'Update', test: 'Test' }[command]!;
  let candidate: PluginCandidate;
  try {
    candidate = await preparePlugin(spec, { home, cwd: deps.cwd, version: VERSION });
  } catch (error) {
    return failed(what, error);
  }
  try {
    const { manifest, installed, integrity } = candidate;
    if (command === 'inspect') {
      if (json) out.write(JSON.stringify(summary(candidate), null, 2) + '\n');
      else out.write(describe(candidate, true));
      return 0;
    }
    if (command === 'test') {
      const [tool, input] = more;
      if (!tool) out.write(describe(candidate, true));
      const confirm = deps.confirm ?? terminalConfirm();
      const { cwd } = deps;
      const said = await tryPlugin({ cwd, home, path: spec, manifest, tool, input, confirm });
      if (tool) out.write(`${visible(said ?? '')}\n`);
      else if (said !== undefined)
        out.write(`✓ Its program loads${said && ` and has the tools: ${said}`}\n`);
      return 0;
    }
    if (command === 'update' && manifest.name !== target)
      throw new Error(`What is there now is another plugin, "${manifest.name}".`);
    if (installed?.integrity === integrity) {
      out.write(`${manifest.name} ${installed.version} is already installed. Nothing to do.\n`);
      return 0;
    }
    out.write(describe(candidate));
    if (!yes) {
      const confirm = deps.confirm ?? terminalConfirm();
      if (!confirm) {
        err.write(
          'Not installed: there is nobody to ask here. If you agree to the above, add --yes.\n',
        );
        return 1;
      }
      if (!(await confirm(`\n${installed ? 'Update' : 'Install'} ${manifest.name}? [y/N] `))) {
        out.write('Not installed.\n');
        return 1;
      }
    }
    await candidate.install();
    out.write(`✓ Installed ${manifest.name}@${manifest.version} (trusted: user).\n`);
    if (installed) out.write(`  To go back: deepcode plugins rollback ${manifest.name}\n`);
    const { disabledPlugins } = (await loadSettings({ cwd: deps.cwd, home })).merged;
    if (disabledPlugins?.includes(manifest.name))
      out.write('  It is switched off in your settings (disabledPlugins).\n');
    return 0;
  } catch (error) {
    return failed(what, error);
  } finally {
    await candidate.discard();
  }
}

function terminalConfirm(): PluginsCmdDeps['confirm'] {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return undefined;
  return async (question) => {
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    try {
      return /^y(es)?$/i.test((await prompt.question(question)).trim());
    } finally {
      prompt.close();
    }
  };
}

function describe(candidate: PluginCandidate, everything = false): string {
  const { manifest, installed, permissions, added, removed, source, warnings } = candidate;
  const lines = [
    `${manifest.name} ${installed ? `${installed.version} → ` : ''}${manifest.version}`,
    ...(manifest.description ? [`  ${manifest.description}`] : []),
    `  From: ${source}`,
    ...(manifest.author ? [`  By, as it says itself: ${String(manifest.author)}`] : []),
    '',
  ];
  const listing = (title: string, mark: string, rows: PluginPermission[]): void => {
    if (rows.length === 0) return;
    lines.push(title, ...rows.map((row) => `  ${mark} ${describePermission(row)}`));
  };
  if (permissions.length === 0) lines.push('It adds nothing that DeepCode would load.');
  else if (!installed || everything) listing('What it does:', '•', permissions);
  if (installed) {
    if (added.length + removed.length === 0) lines.push('It can do the same as before.');
    listing('New since the installed version:', '+', added);
    listing('No longer in it:', '-', removed);
  }
  lines.push(...warnings.map((warning) => `⚠ ${warning}`));
  return lines.map((line) => `${visibleLine(line)}\n`).join('');
}

/** For scripts: everything but the functions. */
function summary(candidate: PluginCandidate) {
  const { install: _install, discard: _discard, ...rest } = candidate;
  return rest;
}

async function list(deps: PluginsCmdDeps, json: boolean, out: Writable): Promise<number> {
  const { cwd, home = homedir() } = deps;
  const settings = await loadSettings({ cwd, home });
  const disabled = new Set(settings.merged.disabledPlugins ?? []);
  // discoverPlugins only returns trusted + hash-matched plugins (what the agent
  // actually loads); everything else on disk surfaces in hashMismatches.
  const { plugins, hashMismatches: issues } = await discoverPlugins({ home });
  const { plugins: trust } = await loadTrustState(home);
  const rows = plugins.map(({ manifest, path }) => ({
    name: manifest.name,
    version: manifest.version,
    description: manifest.description,
    enabled: !disabled.has(manifest.name),
    path,
    source: trust[manifest.name]?.source,
    previous: trust[manifest.name]?.previous?.version,
  }));
  const found = new Set([...rows.map(({ name }) => name), ...issues.map((i) => i.split(':')[0]!)]);
  for (const name of Object.keys(trust))
    if (!found.has(name))
      issues.push(`${name}: its files are missing; install it again, or uninstall it`);
  if (json) {
    out.write(JSON.stringify({ plugins: rows, issues }, null, 2) + '\n');
    return 0;
  }
  if (rows.length === 0 && issues.length === 0) {
    out.write('No plugins installed (~/.deepcode/plugins).\n');
    return 0;
  }
  for (const { name, version, enabled, description, source } of rows) {
    const about = description ? `  — ${description}` : '';
    out.write(visibleLine(`${name}@${version}${enabled ? '' : ' (disabled)'}${about}`) + '\n');
    if (source) out.write(`  from ${visibleLine(source)}\n`);
  }
  if (issues.length > 0) {
    out.write('\nNot loaded:\n');
    for (const issue of issues) out.write(`  ⚠ ${visibleLine(issue)}\n`);
    out.write('Install one again to approve its files as they are.\n');
  }
  return 0;
}
