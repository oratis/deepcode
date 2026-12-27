import type { TurnSnapshot } from '@deepcode/protocol';

/** The last text of the agent in that turn. */
export function lastWords({ items }: TurnSnapshot): string {
  for (const { type, payload } of [...items].reverse()) {
    if (type !== 'assistant_message') continue;
    const { content } = (payload.message ?? {}) as { content?: Array<Record<string, unknown>> };
    const text = (Array.isArray(content) ? content : [])
      .filter((block) => block.type === 'text')
      .map((block) => String(block.text))
      .join('\n')
      .trim();
    if (text) return text;
  }
  return '';
}
