// Says what became of an update, above the conversation. Relaunching ends every
// running turn, so while one runs the button waits and says why.

import { useState, type JSX } from 'react';
import type { UpdateState } from '../lib/updater.js';

interface BannerProps {
  state: UpdateState;
  /** A turn runs in some session. */
  busy: boolean;
  onInstall: () => void;
  onRelaunch: () => Promise<void>;
}

export function UpdateBanner({
  state,
  busy,
  onInstall,
  onRelaunch,
}: BannerProps): JSX.Element | null {
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [relaunching, setRelaunching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const text = bannerText(state, busy);
  if (!text || dismissed === state.phase) return null;

  async function relaunch(): Promise<void> {
    setRelaunching(true);
    setError(null);
    try {
      await onRelaunch();
    } catch (cause) {
      setError(`Could not relaunch: ${String(cause)}. Quit and open DeepCode instead.`);
      setRelaunching(false);
    }
  }

  return (
    <div className="update-banner" role="status">
      <span>{error ?? text}</span>
      {(state.phase === 'available' || state.phase === 'failed') && (
        <button type="button" onClick={onInstall}>
          {state.phase === 'failed' ? 'Try again' : 'Download and install'}
        </button>
      )}
      {state.phase === 'ready' && (
        <button type="button" onClick={() => void relaunch()} disabled={busy || relaunching}>
          {relaunching ? 'Relaunching…' : 'Relaunch now'}
        </button>
      )}
      <button type="button" className="quiet" onClick={() => setDismissed(state.phase)}>
        Later
      </button>
    </div>
  );
}

/** Null when there is nothing to tell. One nobody asked for stays quiet until it is ready. */
export function bannerText(state: UpdateState, busy: boolean): string | null {
  switch (state.phase) {
    case 'available':
      return `DeepCode ${state.version} is available.`;
    case 'downloading':
      return state.asked ? `Downloading DeepCode ${state.version}…` : null;
    case 'waiting':
      return `DeepCode ${state.version} is downloaded. It is installed when no turn is running.`;
    case 'ready':
      return busy
        ? `DeepCode ${state.version} is installed. Relaunch once no turn is running.`
        : `DeepCode ${state.version} is installed. Relaunch to use it.`;
    case 'failed':
      return state.asked ? `DeepCode ${state.version} was not installed: ${state.reason}` : null;
    default:
      return null;
  }
}
