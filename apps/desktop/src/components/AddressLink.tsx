// Where something on this computer can be reached, opened in the browser of the user.

import { useState, type JSX } from 'react';

import { reasonOf } from '../lib/errors.js';
import { t } from '../lib/i18n.js';
import type { LocalAddress } from '../lib/jobs.js';
import { openUrl } from '../lib/tauri-api.js';

export function AddressLink({ address }: { address: LocalAddress }): JSX.Element {
  const [error, setError] = useState<string | null>(null);
  return (
    <>
      <button
        type="button"
        className="ch-link"
        aria-label={t('Open {address} in the browser', { address: address.label })}
        title={address.href}
        onClick={() => {
          setError(null);
          openUrl(address.href).catch((cause: unknown) => setError(reasonOf(cause)));
        }}
      >
        {address.label} ↗
      </button>
      {error && <span role="alert">{t('Could not open it: {error}', { error })}</span>}
    </>
  );
}
