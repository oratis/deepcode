// The two themes in index.css: both complete, and readable.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const css = readFileSync(new URL('../index.css', import.meta.url), 'utf8');
const block = (selector: string): Map<string, string> => {
  const start = css.indexOf(`${selector} {`);
  const body = css.slice(start, css.indexOf('\n}', start));
  return new Map(
    [...body.matchAll(/(--[\w-]+): ([^;]+);/g)].map(([, name, value]) => [name!, value!]),
  );
};
const themes = { dark: block(':root'), light: block(":root[data-theme='light']") };

/** WCAG 2 contrast of two `#rrggbb` colors. */
function contrast(a: string, b: string): number {
  const luminance = (color: string): number => {
    const [r, g, blue] = [1, 3, 5].map((at) => {
      const channel = parseInt(color.slice(at, at + 2), 16) / 255;
      return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * blue!;
  };
  const [low, high] = [luminance(a), luminance(b)].sort((x, y) => x - y);
  return (high! + 0.05) / (low! + 0.05);
}

describe('themes', () => {
  it('has a light value for every color of the dark one', () => {
    const colors = [...themes.dark].filter(
      ([name, value]) => /#|rgba|^\d+ \d+ \d+$/.test(value) && name !== '--brand-deep',
    );
    expect(colors.length).toBeGreaterThan(30);
    for (const [name] of colors) expect([...themes.light.keys()], name).toContain(name);
  });

  it.each(Object.entries(themes))('is readable: %s', (_, theme) => {
    const pairs = [
      ...['--text-0', '--text-1', '--text-2', '--text-3', '--brand-ink'].flatMap((text) =>
        ['--bg-0', '--bg-1', '--bg-2'].map((surface) => [text, surface]),
      ),
      ...['--accent', '--warn', '--error', '--ok', '--violet'].map((text) => [text, '--bg-2']),
      ['--warn-ink', '--warn-bg'],
      ['--error-ink', '--error-bg'],
    ];
    for (const [text, surface] of pairs)
      expect(
        contrast(theme.get(text!)!, theme.get(surface!)!),
        `${text} on ${surface}`,
      ).toBeGreaterThanOrEqual(4.5);
  });
});
