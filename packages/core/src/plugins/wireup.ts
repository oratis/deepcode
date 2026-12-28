// Plugin wire-up — orchestrates discovery → spawn → register into live registries.
// Spec: docs/DEVELOPMENT_PLAN.md §3.14 + plugin-security.md §3.5
// Milestone: M5.2 (live registry wireup; OS sandbox of subprocess is M5.2-ext)
//
// The agent host calls `wirePlugins()` once at startup. It returns a handle
// that the host MUST `shutdown()` before exit, so child processes don't leak.
//
// What this does:
//   1. discoverPlugins() — scan ~/.deepcode/plugins/, verify hashes, skip disabled.
//   2. spawnAllPlugins() — start each enabled plugin in its own node subprocess.
//      Capability bridge (fs_read/fs_write/bash/fetch) routes through the host's
//      ToolRegistry, so plugin file/exec/net access is gated by mode + permission
//      + sandbox just like any other tool call.
//   3. Merge each plugin's `contributes.hooks` (from manifest) into the live
//      HookDispatcher.
//   4. Surface plugin-contributed status lines, modes, agents as metadata so
//      `/plugins` can list them. (Their actual *execution* awaits M5.2-rest.)

import { promises as fs } from 'node:fs';
import { homedir } from 'node:os';
import type { Hooks } from '../config/types.js';
import type { HookDispatcher } from '../hooks/dispatcher.js';
import type { HookContext } from '../hooks/types.js';
import type { ToolHandler } from '../types.js';
import { discoverPlugins, type DiscoverOptions, type InstalledPlugin } from './manifest.js';
import { missingPermissions } from './permissions.js';
import { PluginProgram } from './runtime/program.js';
import { PluginSubprocess, shutdownAllPlugins, spawnAllPlugins } from './runtime/subprocess.js';

export interface PluginCapabilityBridge {
  fs_read: (path: string, signal?: AbortSignal) => Promise<string>;
  fs_write: (path: string, content: string, signal?: AbortSignal) => Promise<void>;
  bash: (
    cmd: string,
    signal?: AbortSignal,
  ) => Promise<{ stdout: string; stderr: string; exitCode: number; truncated?: boolean }>;
  fetch: (
    url: string,
    opts?: { method?: string; body?: string },
    signal?: AbortSignal,
  ) => Promise<string>;
}

export interface WirePluginsOpts {
  home?: string;
  /** Direct DeepCode data directory (contains plugins/ and plugins-trust.json). */
  directory?: string;
  /** Plugins disabled via settings.disabledPlugins. */
  disabled?: string[];
  /** Live hook dispatcher to merge plugin-contributed hooks into. */
  hooks: HookDispatcher;
  /** Capability bridge — required for the subprocess to call back into host. */
  capabilities: PluginCapabilityBridge;
  /**
   * Optional OS sandbox config — applied to each plugin's node subprocess.
   * Defaults to an isolated plugin process; explicit full access opts out.
   */
  sandbox?: import('../config/types.js').SandboxConfig;
  /**
   * Optional logger; defaults to writing to stderr. Avoids cluttering stdout
   * in headless mode where stdout is reserved for JSON output.
   */
  log?: (line: string) => void;
}

export interface WiredPlugin {
  plugin: InstalledPlugin;
  /** Present only for a program without tools. One with tools starts with the first call. */
  subprocess?: PluginSubprocess;
  /** Hook events the plugin's manifest declared it contributes to. */
  contributedHookEvents: string[];
  /** What the model can call, run by its program. */
  contributedTools: ToolHandler[];
}

export interface WireResult {
  plugins: WiredPlugin[];
  /** Plugins discovered but skipped (hash drift, missing trust, etc.). */
  hashMismatches: string[];
  /** Discovered plugins whose program did not start, each with the reason. */
  spawnFailures: string[];
  /** Convenience: shutdown all spawned subprocesses. Idempotent. */
  shutdown: () => Promise<void>;
}

/**
 * Resolve and wire plugins for the current session.
 *
 * If no plugins are installed or the plugins dir doesn't exist, this returns
 * an empty WireResult with a no-op shutdown.
 */
export async function wirePlugins(opts: WirePluginsOpts): Promise<WireResult> {
  const home = opts.home ?? homedir();
  const log = opts.log ?? ((s: string) => process.stderr.write(s + '\n'));

  const discoverOpts: DiscoverOptions = {
    home,
    directory: opts.directory,
    disabled: opts.disabled,
  };
  const { plugins: discovered, hashMismatches } = await discoverPlugins(discoverOpts);
  if (discovered.length === 0) {
    return { plugins: [], hashMismatches, spawnFailures: [], shutdown: async () => {} };
  }

  // A skills/MCP/hooks-only plugin is valid and does not need a subprocess.
  const enabled = discovered.filter((p) => p.enabled);
  const runnable: InstalledPlugin[] = [];
  const programs = new Map<InstalledPlugin, PluginProgram>();
  const { capabilities: host, sandbox } = opts;
  const spawnFailures: string[] = [];
  for (const plugin of enabled) {
    const { name, contributes } = plugin.manifest;
    if (contributes?.tools?.length) {
      const tools = contributes.tools.map((tool) => ({ kind: 'tool' as const, value: tool.name }));
      if (missingPermissions(tools, plugin.approved ?? []).length === 0)
        programs.set(plugin, new PluginProgram({ plugin, host, sandbox }));
      else
        spawnFailures.push(`${name}: you were not shown its tools. Install it again to see them`);
      continue;
    }
    try {
      await fs.access(`${plugin.path}/index.js`);
      runnable.push(plugin);
    } catch {
      // No executable runtime; declarative contributions remain active.
    }
  }

  // Spawn each enabled plugin that declares executable code via index.js.
  const subprocesses = await spawnAllPlugins({ plugins: runnable, host, sandbox }, (name, reason) =>
    spawnFailures.push(`${name}: ${reason}`),
  );

  try {
    // spawnAllPlugins returns successfully-started subprocesses, each exposing
    // its source plugin via the `.plugin` getter. Failed starts are dropped.
    const wired: WiredPlugin[] = [];
    for (const plugin of enabled) {
      const sub = subprocesses.find(
        (candidate) => candidate.plugin.manifest.name === plugin.manifest.name,
      );
      const events = Object.keys(plugin.manifest.contributes?.hooks ?? {});
      wired.push({
        plugin,
        subprocess: sub,
        contributedHookEvents: events,
        contributedTools: programs.get(plugin)?.tools() ?? [],
      });
      // Merge declared hook matchers into the live dispatcher. The hooks
      // manifest from a plugin must follow the same shape as settings.hooks.
      const declared = plugin.manifest.contributes?.hooks;
      if (declared && Object.keys(declared).length > 0) {
        opts.hooks.mergeHooks(declared as Hooks, async (handler, context) => {
          if (handler.type === 'command' && handler.command) {
            const result = await opts.capabilities.bash(
              hookCommand(handler.command, context, plugin.path),
              context.signal,
            );
            if (result.truncated)
              throw new Error(
                'External hook output was truncated; refusing an incomplete decision',
              );
            return result;
          }
          // The current broker exposes GET only. Do not silently replace a POST hook.
          throw new Error(
            'External HTTP hook requires an approved POST capability (not available)',
          );
        });
      }
    }

    if (wired.length > 0) {
      const hookEventCount = wired.reduce((n, w) => n + w.contributedHookEvents.length, 0);
      log(`  ⊞ Plugins: ${wired.length} loaded · ${hookEventCount} hook event(s) contributed`);
    }

    let shut = false;
    const shutdown = async (): Promise<void> => {
      if (shut) return;
      shut = true;
      await shutdownAllPlugins([...subprocesses, ...programs.values()]);
    };

    return { plugins: wired, hashMismatches, spawnFailures, shutdown };
  } catch (error) {
    await shutdownAllPlugins(subprocesses);
    throw error;
  }
}

/** Preserve command-hook stdin/env while sending the entire command through Bash approval. */
function hookCommand(command: string, context: HookContext, pluginRoot: string): string {
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  const payload = JSON.stringify({ event: context.event, payload: context.payload });
  const environment = {
    ...context.env,
    DEEPCODE_HOOK_EVENT: context.event,
    DEEPCODE_TRIGGERED_AT: context.triggeredAt,
    DEEPCODE_PLUGIN_ROOT: pluginRoot,
  };
  const assignments = Object.entries(environment).map(([name, value]) => {
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name)) throw new Error('Invalid hook environment name');
    return quote(`${name}=${value}`);
  });
  return `printf '%s' ${quote(payload)} | /usr/bin/env ${assignments.join(' ')} /bin/sh -c ${quote(command)}`;
}

/**
 * Sanity helper exposed for tests / tools: returns whether a plugin dir is
 * present without spawning anything.
 */
export async function hasInstalledPlugins(home?: string, directory?: string): Promise<boolean> {
  const root = directory ? `${directory}/plugins` : `${home ?? homedir()}/.deepcode/plugins`;
  try {
    const entries = await fs.readdir(root);
    return entries.some((e) => !e.startsWith('.'));
  } catch {
    return false;
  }
}
