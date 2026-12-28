// What the recorded turns used, for the usage screen.

import type { ModelUsage } from './types.js';

/** The turns of one day, folder and model. */
export interface UsageRow extends ModelUsage {
  /** `YYYY-MM-DD` on the server's clock, when the turns started. */
  day: string;
  cwd: string;
  /** One that also asked another model counts there as well. */
  turns: number;
  /** Estimated from list prices. Null when the model's price is not known. */
  costYuan: number | null;
}

export interface UsageSummaryResult {
  /** Newest day first. */
  rows: UsageRow[];
  /** Turns that ended without a record of what they used. */
  unrecordedTurns: number;
}
