import type { ApprovalRequestedEvent } from '@deepcode/protocol';

/**
 * Text for a VS Code notification or input box, which would otherwise turn
 * `[label](https://… "title")` into a link that shows only the label. A command
 * or question the model wrote could hide its own middle that way, or carry a
 * `command:` link.
 *
 * As long as before, because VS Code cuts at 1000 characters without a clear mark
 * and the app-server has already made the text fit.
 */
export function plainText(text: string): string {
  return text.replaceAll('](', ']（');
}

/** Where VS Code cuts the text of a notification. */
const SHOWN = 1000;

/** What to ask, and the rule if it can be offered: only one that shows as a whole. */
export function approvalPrompt({
  toolName,
  reason,
  rule,
}: Pick<ApprovalRequestedEvent, 'toolName' | 'reason' | 'rule'>): {
  message: string;
  rule?: string;
} {
  const message = plainText(`${toolName}: ${reason}`);
  if (!rule) return { message };
  const offered = plainText(`${message}. “Always allow” adds this rule to the project: ${rule}`);
  return offered.length > SHOWN ? { message } : { message: offered, rule };
}
