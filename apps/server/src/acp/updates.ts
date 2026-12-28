// What a session does, in the words of the Agent Client Protocol.

import { isAbsolute, relative, resolve } from 'node:path';

import { presentToolCall, readToolLocations } from '@deepcode/core';
import type { ThreadSnapshot } from '@deepcode/protocol';

export type Update = { sessionUpdate: string } & Record<string, unknown>;
type Input = Record<string, unknown>;
interface Result {
  content: string;
  isError?: boolean;
  data?: Record<string, unknown>;
}

export const textBlock = (text: string) => ({ type: 'text', text });
export const content = (text: string) => ({ type: 'content', content: textBlock(text) });
export const message = (text: string): Update => ({
  sessionUpdate: 'agent_message_chunk',
  content: textBlock(text),
});
export const thought = (text: string): Update => ({
  sessionUpdate: 'agent_thought_chunk',
  content: textBlock(text),
});

const KINDS: Record<string, string> = {
  Read: 'read',
  Edit: 'edit',
  Write: 'edit',
  NotebookEdit: 'edit',
  Grep: 'search',
  Glob: 'search',
  SessionSearch: 'search',
  ToolSearch: 'search',
  Bash: 'execute',
  ShellRun: 'execute',
  WebFetch: 'fetch',
  WebSearch: 'fetch',
  Task: 'think',
  EnterPlanMode: 'switch_mode',
  ExitPlanMode: 'switch_mode',
};
export const kindOf = (tool: string): string =>
  Object.hasOwn(KINDS, tool) ? KINDS[tool]! : 'other';

/** One call of a tool, and what it shows before there is a result. */
export interface Call {
  id: string;
  name: string;
  title: string;
  input: Input;
  content: unknown[];
}

export function openCall(cwd: string, id: string, name: string, input: Input): Call {
  const { diff } = presentToolCall(name, input);
  const change = diff && {
    type: 'diff',
    path: resolve(cwd, diff.path),
    // Only a call of Edit says what was there before.
    oldText: name === 'Edit' ? diff.before : null,
    newText: diff.after,
  };
  return { id, name, title: titleOf(cwd, name, input), input, content: change ? [change] : [] };
}

export function callUpdate(cwd: string, call: Call): Update {
  const { id, name, title, input } = call;
  const path = [input.file_path, input.notebook_path, input.path].find(
    (value) => typeof value === 'string',
  ) as string | undefined;
  const line = name === 'Read' && Number.isInteger(input.offset) ? { line: input.offset } : {};
  return {
    sessionUpdate: 'tool_call',
    ...{ toolCallId: id, title, kind: kindOf(name) },
    ...{ status: 'in_progress', rawInput: input },
    ...(path !== undefined && { locations: [{ path: resolve(cwd, path), ...line }] }),
    ...(call.content.length > 0 && { content: call.content }),
  };
}

export function resultUpdate(call: Call, result: Result): Update {
  const { isError = false } = result;
  const found = readToolLocations(result.data).map(({ path, line }) => ({
    path,
    ...(line !== undefined && { line }),
  }));
  // What a change did is the change. Its failure has to be read.
  const shown =
    call.content.length > 0 && !isError ? call.content : [content(fenced(result.content))];
  return {
    ...{ sessionUpdate: 'tool_call_update', toolCallId: call.id },
    ...{ status: isError ? 'failed' : 'completed', content: shown },
    ...(found.length > 0 && { locations: found }),
  };
}

function titleOf(cwd: string, name: string, input: Input): string {
  const { target, command } = presentToolCall(name, input);
  const subject = (command ?? target)?.split('\n')[0];
  if (!subject) return name;
  if (command !== undefined) return subject;
  const inside = isAbsolute(subject) ? relative(cwd, subject) : subject;
  return `${name} ${inside && !inside.startsWith('..') ? inside : subject}`;
}

/** Text that is not Markdown, for a client that shows Markdown. */
export function fenced(text: string): string {
  const longest = Math.max(2, ...(text.match(/`+/g) ?? []).map(({ length }) => length));
  const fence = '`'.repeat(longest + 1);
  return `${fence}\n${text}\n${fence}`;
}

/** The task list of a `TodoWrite` call, which the client draws itself. */
export function planOf({ name, input }: Pick<Call, 'name' | 'input'>): Update | undefined {
  if (name !== 'TodoWrite' || !Array.isArray(input.todos)) return undefined;
  const entries = (input.todos as Array<{ content?: unknown; status?: unknown }>).map(
    ({ content, status }) => ({ content: String(content), priority: 'medium', status }),
  );
  return { sessionUpdate: 'plan', entries };
}

/** Everything that was said and done in a session, for a client that opens it. */
export function* replay(thread: ThreadSnapshot): Generator<Update> {
  const { cwd } = thread;
  const calls = new Map<string, Call>();
  for (const { type, payload } of thread.turns.flatMap(({ items }) => items)) {
    if (type === 'user_message' && typeof payload.text === 'string' && payload.text)
      yield { sessionUpdate: 'user_message_chunk', content: textBlock(payload.text) };
    if (type === 'error') yield message(remark(String(payload.message ?? '')));
    if (type !== 'assistant_message' && type !== 'tool_result') continue;
    const blocks = (payload.message as { content?: unknown } | undefined)?.content;
    for (const block of Array.isArray(blocks) ? (blocks as Input[]) : []) {
      if (block.type === 'text' && block.text) yield message(String(block.text));
      if (block.type === 'thinking' && block.text) yield thought(String(block.text));
      if (block.type === 'tool_use') {
        const input = (block.input ?? {}) as Input;
        const call = openCall(cwd, String(block.id), String(block.name), input);
        calls.set(call.id, call);
        if (!planOf(call)) yield callUpdate(cwd, call);
      }
      const call = block.type === 'tool_result' && calls.get(String(block.tool_use_id));
      if (call)
        yield finished(call, { content: plain(block.content), isError: block.is_error === true });
    }
  }
}

/** The task list if that is what the call was for, or else its result. */
export function finished(call: Call, result: Result): Update {
  const plan = planOf(call);
  if (!plan) return resultUpdate(call, result);
  return result.isError ? message(remark(result.content)) : plan;
}

/** Something that DeepCode says and not the model. */
export const remark = (text: string): string => `\n\n> ${text.replaceAll('\n', '\n> ')}\n\n`;

function plain(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  return (value as Input[])
    .map((block) => (block.type === 'text' ? String(block.text) : `[${String(block.type)}]`))
    .join('\n');
}
