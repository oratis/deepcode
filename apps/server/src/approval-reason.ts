import { allowRuleFor, PAYMENT_ACTION } from '@deepcode/core';

/** Input that says what the call does. Every other tool shows all of its input. */
const SUBJECT: Record<string, string> = {
  Bash: 'command',
  ShellRun: 'command',
  Edit: 'file_path',
  Write: 'file_path',
  NotebookEdit: 'notebook_path',
  WebFetch: 'url',
};
// VS Code cuts a notification at 1000 characters, tool name included. Staying
// below that keeps our own mark visible.
const LIMIT = 600;
/** For the reason, and for one value of many: a long one must not push the rest out. */
const PART_LIMIT = 200;

/**
 * What an approval says on every client: why it is asked, then what will run.
 * One line without control or bidirectional characters, so nothing in it can
 * reorder or hide the rest, and a cut is always marked.
 */
export function approvalReason(
  toolName: string,
  input: Record<string, unknown>,
  reason = 'requires approval',
  /** What the call is about, if its input does not tell. */
  about?: string,
): string {
  // A payment's reason is already complete; the user must see it unaltered.
  if (toolName === PAYMENT_ACTION) return reason;
  const subject = Object.hasOwn(SUBJECT, toolName) ? input[SUBJECT[toolName]!] : undefined;
  const summary =
    typeof subject === 'string'
      ? subject
      : (about ??
        JSON.stringify(input, (_key, value: unknown) =>
          typeof value === 'string' ? cut(value, PART_LIMIT) : value,
        ));
  return `${cut(visible(reason), PART_LIMIT)}: ${cut(visible(summary), LIMIT)}`;
}

/**
 * The rule that "always" stores for this call. None when a client could not show
 * it in full and as it is: nobody can agree to a rule they cannot read.
 */
export function approvalRule(toolName: string, input: Record<string, unknown>): string | undefined {
  const rule = allowRuleFor({ tool: toolName, input });
  return rule !== null && rule.length <= LIMIT && visible(rule) === rule ? rule : undefined;
}

function visible(text: string): string {
  return (
    text
      .replace(/\r?\n/g, ' ⏎ ')
      // Control, format and unassigned characters, every space but the plain one,
      // and letters and symbols that are drawn as nothing.
      .replace(
        /\p{C}|[^\P{Z} ]|\p{Default_Ignorable_Code_Point}|\u2800/gu,
        (character) => `\\u{${character.codePointAt(0)!.toString(16)}}`,
      )
  );
}

function cut(text: string, limit: number): string {
  const rest = text.length - limit;
  return rest > 0 ? `${text.slice(0, limit)}… [CUT: ${rest} more characters]` : text;
}
