// Which entries ⌘K shows for what was typed, and in which order.

/** In the order they are listed. Sessions that wait for the user always come first. */
export const PALETTE_GROUPS = ['waiting', 'sessions', 'commands', 'settings'] as const;
export type PaletteGroup = (typeof PALETTE_GROUPS)[number];

export interface PaletteEntry {
  id: string;
  group: PaletteGroup;
  title: string;
  /** Shown beside the title, and searched after it. */
  detail?: string;
  /** Searched but not shown, such as the English name in another language. */
  words?: string;
  /** Keys that do the same. */
  keys?: string;
}

const RECENT = 6;
const MOST = 20;

/** `entries` in the order to list them within a group: newest or most useful first. */
export function findEntries<T extends PaletteEntry>(entries: readonly T[], query: string): T[] {
  const terms = query.toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const most = terms.length > 0 ? MOST : RECENT;
  return PALETTE_GROUPS.flatMap((group) => {
    const found = entries
      .filter((entry) => entry.group === group)
      .map((entry) => ({ entry, score: score(entry, terms) }))
      .filter(({ score }) => score >= 0)
      // Stable, so equals keep the order they came in.
      .sort((a, b) => b.score - a.score)
      .map(({ entry }) => entry);
    return group === 'sessions' ? found.slice(0, most) : found;
  });
}

/** Every term has to be somewhere; -1 when one is not. */
function score(entry: PaletteEntry, terms: readonly string[]): number {
  const title = entry.title.toLocaleLowerCase();
  const rest = `${entry.detail ?? ''} ${entry.words ?? ''}`.toLocaleLowerCase();
  let sum = 0;
  for (const term of terms) {
    const at = title.indexOf(term);
    if (at === 0) sum += 3;
    else if (at > 0) sum += /[\s\p{P}]/u.test(title[at - 1]!) ? 2 : 1;
    else if (!rest.includes(term)) return -1;
  }
  return sum;
}
