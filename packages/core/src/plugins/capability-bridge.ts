import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { bashProcessOutput } from '../tools/bash.js';
import type { ToolExecutionBinding } from '../runtime/tool-execution.js';
import type { PluginCapabilityBridge } from './wireup.js';

/** A transport adapter only: policy and effects belong to the active executor. */
export function createPluginCapabilityBridge(
  binding: Pick<ToolExecutionBinding, 'run'>,
): PluginCapabilityBridge {
  const run = (name: string, input: Record<string, unknown>, signal?: AbortSignal) =>
    binding.run(name, input, `plugin-${randomUUID()}`, signal);
  const execute: typeof run = async (...call) => {
    const result = await run(...call);
    if (result.isError) throw new Error(result.content);
    return result;
  };
  return {
    fs_read: async (path, signal) => {
      // The tool decides whether, and which file. What it returns is for a model:
      // with line numbers, and only the first lines of a long file.
      const { data } = await execute('Read', { file_path: path }, signal);
      return readFile((data as { file: string }).file, { encoding: 'utf8', signal });
    },
    fs_write: async (path, content, signal) => {
      await execute('Write', { file_path: path, content }, signal);
    },
    bash: async (command, signal) => {
      const result = await run('Bash', { command }, signal);
      const data = result.data as
        { stderr?: string; exitCode?: number; spill?: unknown } | undefined;
      // A command that ran and failed is an answer. `grep` ends with 1 if it finds nothing.
      if (result.isError && !data?.exitCode) throw new Error(result.content);
      const output = bashProcessOutput(result);
      // A broker must not expose raw output beyond the execution service's spill ceiling.
      const truncated = !!data?.spill || !!output?.truncated;
      return {
        stdout: truncated ? result.content : (output?.stdout ?? result.content),
        stderr: truncated ? '' : (output?.stderr ?? data?.stderr ?? ''),
        exitCode: data?.exitCode ?? 0,
        truncated,
      };
    },
    fetch: async (url, options, signal) => {
      if ((options?.method && options.method !== 'GET') || options?.body !== undefined)
        throw new Error('Plugin fetch supports GET without a body only');
      return (await execute('WebFetch', { url }, signal)).content;
    },
  };
}
