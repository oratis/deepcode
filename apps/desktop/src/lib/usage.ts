// Adding up the rows of a usage summary for the screen.

import type { UsageRow } from '@deepcode/protocol';

export type UsageTotals = Pick<
  UsageRow,
  'turns' | 'inputTokens' | 'cacheReadTokens' | 'outputTokens' | 'reasoningTokens'
> & {
  /** What the models with a known price cost. */
  costYuan: number;
  /** Models without one, so `costYuan` is not all of it. */
  unpriced: string[];
};

/** The rows of the last `days` days, today included. Days are those of the local calendar. */
export function lastDays(rows: readonly UsageRow[], days: number, today: Date): UsageRow[] {
  const first = new Date(today.getFullYear(), today.getMonth(), today.getDate() - days + 1);
  const two = (value: number): string => String(value).padStart(2, '0');
  const from = `${first.getFullYear()}-${two(first.getMonth() + 1)}-${two(first.getDate())}`;
  return rows.filter((row) => row.day >= from);
}

export function totalOf(rows: readonly UsageRow[]): UsageTotals {
  const total: UsageTotals = {
    turns: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    costYuan: 0,
    unpriced: [],
  };
  for (const row of rows) {
    total.turns += row.turns;
    total.inputTokens += row.inputTokens;
    total.cacheReadTokens += row.cacheReadTokens;
    total.outputTokens += row.outputTokens;
    total.reasoningTokens += row.reasoningTokens;
    if (row.costYuan !== null) total.costYuan += row.costYuan;
    else if (!total.unpriced.includes(row.model)) total.unpriced.push(row.model);
  }
  return total;
}

/** One total per day, model or folder. Days newest first, the rest dearest first. */
export function totalsBy(
  rows: readonly UsageRow[],
  field: 'day' | 'model' | 'cwd',
): Array<[string, UsageTotals]> {
  const groups = new Map<string, UsageRow[]>();
  for (const row of rows) groups.set(row[field], [...(groups.get(row[field]) ?? []), row]);
  const totals = [...groups].map(([name, group]): [string, UsageTotals] => [name, totalOf(group)]);
  return totals.sort(([a, one], [b, two]) =>
    field === 'day'
      ? b.localeCompare(a)
      : two.costYuan - one.costYuan || two.inputTokens - one.inputTokens,
  );
}
