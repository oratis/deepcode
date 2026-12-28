// Settings → Usage: what the recorded sessions used, and what that costs by list price.

import { useEffect, useMemo, useState, type JSX } from 'react';
import type { UsageSummaryResult } from '@deepcode/protocol';
import { Card, Screen } from '../components/Screen.js';
import { reasonOf } from '../lib/errors.js';
import { rich, t, type Phrase } from '../lib/i18n.js';
import { cachedShare, yuan } from '../lib/spend.js';
import { openUrl } from '../lib/tauri-api.js';
import { lastDays, totalOf, totalsBy, type UsageTotals } from '../lib/usage.js';

const PERIODS: Array<{ days: number; label: Phrase }> = [
  { days: 7, label: 'Last 7 days' },
  { days: 30, label: 'Last 30 days' },
  { days: Infinity, label: 'Everything' },
];
const BREAKDOWNS: Array<{ field: 'day' | 'model' | 'cwd'; title: Phrase; column: Phrase }> = [
  { field: 'model', title: 'By model', column: 'Model' },
  { field: 'cwd', title: 'By project', column: 'Folder' },
  { field: 'day', title: 'By day', column: 'Day' },
];
const BILL = 'https://platform.deepseek.com/usage';

export function UsageScreen(): JSX.Element {
  const [summary, setSummary] = useState<UsageSummaryResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [days, setDays] = useState(30);

  useEffect(() => {
    let mounted = true;
    setError(null);
    window.deepcode
      .usage()
      .then((next) => mounted && setSummary(next))
      .catch((cause) => mounted && setError(reasonOf(cause)));
    return () => {
      mounted = false;
    };
  }, [attempt]);

  const rows = useMemo(
    () =>
      summary ? (days === Infinity ? summary.rows : lastDays(summary.rows, days, new Date())) : [],
    [summary, days],
  );
  const total = totalOf(rows);

  return (
    <Screen
      title={t('Usage')}
      subtitle={t('Tokens and estimated cost')}
      actions={
        <button
          type="button"
          className="btn btn-secondary"
          onClick={() => setAttempt((n) => n + 1)}
        >
          {t('Refresh')}
        </button>
      }
    >
      <div style={{ maxWidth: 900, margin: '0 auto' }}>
        {error && (
          <p role="alert" style={{ color: 'var(--error)' }}>
            {t('Could not read the usage: {reason}', { reason: error })}
          </p>
        )}
        {!summary && !error && (
          <p role="status" className="muted">
            {t('Adding up…')}
          </p>
        )}
        {summary && (
          <>
            <fieldset className="segments">
              <legend className="sr-only">{t('Period')}</legend>
              {PERIODS.map(({ days: value, label }) => (
                <label key={label}>
                  <input
                    type="radio"
                    name="period"
                    checked={days === value}
                    onChange={() => setDays(value)}
                  />
                  <span>{t(label)}</span>
                </label>
              ))}
            </fieldset>
            <dl className="usage-totals">
              <div>
                <dt>{t('Cost, estimated')}</dt>
                <dd>{cost(total)}</dd>
              </div>
              <div>
                <dt>{t('Input tokens')}</dt>
                <dd>
                  {total.inputTokens.toLocaleString()}
                  <small>{t('{percent}% from the cache', { percent: percent(total) })}</small>
                </dd>
              </div>
              <div>
                <dt>{t('Output tokens')}</dt>
                <dd>
                  {total.outputTokens.toLocaleString()}
                  <small>
                    {t('{count} of them thinking', {
                      count: total.reasoningTokens.toLocaleString(),
                    })}
                  </small>
                </dd>
              </div>
            </dl>
            {rows.length === 0 ? (
              <p className="muted">{t('No turns were recorded in this period.')}</p>
            ) : (
              BREAKDOWNS.map(({ field, title, column }) => (
                <Card key={field} title={t(title)} flush>
                  <table className="usage-table">
                    <thead>
                      <tr>
                        <th scope="col">{t(column)}</th>
                        <th scope="col">{t('Turns')}</th>
                        <th scope="col">{t('Input')}</th>
                        <th scope="col">{t('Cached')}</th>
                        <th scope="col">{t('Output')}</th>
                        <th scope="col">{t('Cost')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {totalsBy(rows, field).map(([name, part]) => (
                        <tr key={name}>
                          <th scope="row">{name}</th>
                          <td>{part.turns.toLocaleString()}</td>
                          <td>{part.inputTokens.toLocaleString()}</td>
                          <td>{percent(part)}%</td>
                          <td>{part.outputTokens.toLocaleString()}</td>
                          <td>{cost(part)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </Card>
              ))
            )}
            <div className="usage-notes">
              {total.unpriced.length > 0 && (
                <p>
                  {t('No price is known for {models}, so the cost leaves them out.', {
                    models: total.unpriced.join(', '),
                  })}
                </p>
              )}
              {summary.unrecordedTurns > 0 && (
                <p>
                  {t(
                    '{count} turns are not in here: they ran before DeepCode kept this record, asked no model, or were cut off.',
                    { count: summary.unrecordedTurns.toLocaleString() },
                  )}
                </p>
              )}
              <p>
                {rich(
                  'Counted from the sessions of this app and the editors on this computer, archived ones included. Sessions in the terminal are not in here, nor are deleted ones. The cost is estimated from list prices. What you really paid is in your {bill}.',
                  {
                    bill: (
                      <a
                        href={BILL}
                        onClick={(event) => {
                          event.preventDefault();
                          void openUrl(BILL);
                        }}
                      >
                        {t('DeepSeek account')}
                      </a>
                    ),
                  },
                )}
              </p>
            </div>
          </>
        )}
      </div>
    </Screen>
  );
}

const percent = (total: UsageTotals): number => Math.round(cachedShare(total) * 100);

function cost(total: UsageTotals): string {
  if (total.unpriced.length === 0) return yuan(total.costYuan);
  return total.costYuan === 0 ? t('unknown') : `≥ ${yuan(total.costYuan)}`;
}
