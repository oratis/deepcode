import { describe, expect, it } from 'vitest';

import { plainText } from './plain-text.js';

/** How VS Code finds links in a message (its `parseLinkedText`). */
const LINK = /\[([^\]]+)\]\(((?:https?:\/\/|command:|file:)[^)\s]+)(?: (["'])(.+?)(\3))?\)/i;

describe('plainText', () => {
  it.each([
    `Bash: requires approval: echo '[ok](https://a.test "'; rm -rf ~; echo '")'`,
    'Bash: requires approval: echo [ok](command:workbench.action.terminal.new)',
    'mcp__[a](file:///x)__run: requires approval: {}',
  ])('leaves no link in %s', (text) => {
    expect(text).toMatch(LINK);
    expect(plainText(text)).not.toMatch(LINK);
    // Nothing is lost: only the bracket is written differently.
    expect(plainText(text).replaceAll('（', '(')).toBe(text);
    expect(plainText(text)).toHaveLength(text.length);
  });

  it('leaves other text as it is', () => {
    const text = 'Bash: requires approval: if [ -f a ]; then (cd b && make); fi';
    expect(plainText(text)).toBe(text);
  });
});
