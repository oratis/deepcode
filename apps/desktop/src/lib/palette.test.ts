import { describe, expect, it } from 'vitest';
import { findEntries, type PaletteEntry } from './palette.js';

const entry = (
  group: PaletteEntry['group'],
  title: string,
  more: Partial<PaletteEntry> = {},
): PaletteEntry => ({ id: `${group}:${title}`, group, title, ...more });
const titles = (entries: PaletteEntry[]): string[] => entries.map(({ title }) => title);

const ENTRIES = [
  entry('settings', 'Usage'),
  entry('commands', 'New session', { words: 'New session' }),
  ...Array.from({ length: 30 }, (_, at) => entry('sessions', `Old work ${at}`)),
  entry('waiting', 'Fix the login page', { detail: 'Needs approval · billing' }),
  entry('waiting', 'Add a boss'),
];

describe('findEntries', () => {
  it('starts with the sessions that wait, then the newest others', () => {
    const found = titles(findEntries(ENTRIES, ''));
    expect(found.slice(0, 3)).toEqual(['Fix the login page', 'Add a boss', 'Old work 0']);
    expect(found.slice(-3)).toEqual(['Old work 5', 'New session', 'Usage']);
  });

  it('keeps waiting sessions first even when another matches better', () => {
    const entries = [...ENTRIES, entry('sessions', 'page'), entry('commands', 'Page setup')];
    expect(titles(findEntries(entries, 'page'))).toEqual([
      'Fix the login page',
      'page',
      'Page setup',
    ]);
  });

  it('needs every word, in the title or beside it', () => {
    expect(titles(findEntries(ENTRIES, 'BILLING login'))).toEqual(['Fix the login page']);
    expect(findEntries(ENTRIES, 'billing boss')).toEqual([]);
  });

  it('puts the start of a title before the start of a word, and that before the middle', () => {
    const entries = ['reopen it', 'please open it', 'open it', 'x.open it'].map((title) =>
      entry('sessions', title),
    );
    expect(titles(findEntries(entries, 'open'))).toEqual([
      'open it',
      'please open it',
      'x.open it',
      'reopen it',
    ]);
  });

  it('finds a translated entry by its own and its English name', () => {
    const entries = [entry('settings', '用量', { words: 'Usage settings' })];
    for (const query of ['用量', 'usage']) expect(findEntries(entries, query)).toHaveLength(1);
  });

  it('lists no more sessions than fit', () => {
    expect(findEntries(ENTRIES, 'old')).toHaveLength(20);
  });
});
