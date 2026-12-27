// Adds up what the recorded turns used. Read from the threads each time: they are
// the only record, so a session that was deleted is no longer counted.

import { estimateCost } from '@deepcode/core';
import {
  allTurns,
  type ThreadSnapshot,
  type UsageRow,
  type UsageSummaryResult,
} from '@deepcode/protocol';

export function usageSummary(threads: ThreadSnapshot[]): UsageSummaryResult {
  const rows = new Map<string, UsageRow>();
  // A fork repeats the turns before it. They were paid for once.
  const seen = new Set<string>();
  let unrecordedTurns = 0;
  for (const thread of threads) {
    for (const turn of allTurns(thread)) {
      if (turn.status === 'in_progress' || seen.has(turn.id)) continue;
      seen.add(turn.id);
      if (!turn.usage) unrecordedTurns++;
      const at = new Date(turn.startedAt);
      const day = localDay(at);
      for (const usage of turn.usage?.models ?? []) {
        const { model } = usage;
        const key = JSON.stringify([day, thread.cwd, model]);
        const cost = estimateCost(usage, model, at);
        const row = rows.get(key) ?? {
          day,
          cwd: thread.cwd,
          model,
          turns: 0,
          inputTokens: 0,
          cacheReadTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
          costYuan: cost.available ? 0 : null,
        };
        row.turns++;
        row.inputTokens += usage.inputTokens;
        row.cacheReadTokens += usage.cacheReadTokens;
        row.outputTokens += usage.outputTokens;
        row.reasoningTokens += usage.reasoningTokens;
        if (row.costYuan !== null) row.costYuan += cost.totalYuan;
        rows.set(key, row);
      }
    }
  }
  return {
    rows: [...rows.values()].sort((a, b) => b.day.localeCompare(a.day)),
    unrecordedTurns,
  };
}

function localDay(at: Date): string {
  const two = (value: number): string => String(value).padStart(2, '0');
  return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}`;
}
