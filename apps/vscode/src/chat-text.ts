// What the panel says about calls, results and findings, live and from the store.

export function toolSummary(input: Record<string, unknown>): string {
  for (const key of ['file_path', 'command', 'pattern', 'path', 'url', 'query']) {
    if (typeof input[key] === 'string') return input[key].slice(0, 160);
  }
  return JSON.stringify(input).slice(0, 160);
}

export function toolKey(turnId: string, itemId: string): string {
  return JSON.stringify([turnId, itemId]);
}

export function bounded(text: string): string {
  return text.length > 24_000
    ? `${text.slice(0, 16_000)}\n… ${text.length - 24_000} characters omitted from the middle. Output shortened in this view. …\n${text.slice(-8_000)}`
    : text;
}

export function assistantText(payload: Record<string, unknown>): string {
  if (typeof payload.text === 'string') return payload.text;
  const message = payload.message as { content?: unknown } | undefined;
  if (!Array.isArray(message?.content)) return '';
  return message.content
    .map((block: { type?: unknown; text?: unknown }) =>
      block?.type === 'text' && typeof block.text === 'string' ? block.text : '',
    )
    .join('');
}

export function findingText({ title, path, startLine, body }: Record<string, unknown>): string {
  return `Review · ${String(title)}\n${String(path)}:${String(startLine)}\n${String(body)}`;
}
