/**
 * Text for a VS Code notification or input box, which would otherwise turn
 * `[label](https://… "title")` into a link that shows only the label. A command
 * or question the model wrote could hide its own middle that way, or carry a
 * `command:` link.
 */
export function plainText(text: string): string {
  return text.replaceAll('](', ']\\u{28}');
}
