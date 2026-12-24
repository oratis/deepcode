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
