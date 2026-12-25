/** A server refusal as the user should read it: the reason, without the wire code. */
export function reasonOf(cause: unknown): string {
  const message = cause instanceof Error ? cause.message : String(cause);
  return message.replace(/^[a-z]+(_[a-z]+)+: /, '');
}
