import { useEffect, useState, useSyncExternalStore } from 'react';
import { Delivery, isOnGitHub } from './delivery.js';
import { requestChanges } from './protocol-agent.js';

const POLL_MS = 30_000;

/**
 * The branch of the thread on screen, read while `open`. `revision` moves when a
 * turn ended, which is when there may be new commits.
 */
export function useDelivery(open: boolean, threadId: string | null, revision: number): Delivery {
  const [delivery] = useState(() => new Delivery(requestChanges));
  const { status, github, githubLoading } = useSyncExternalStore(
    delivery.subscribe,
    delivery.getState,
  );
  // Before the effects below, which ask about the thread shown.
  useEffect(() => delivery.show(threadId), [delivery, threadId]);
  useEffect(() => {
    if (open) void delivery.refresh();
  }, [delivery, open, threadId, revision]);

  // Asked again when the branch, or what was pushed of it, is another.
  const pushed = isOnGitHub(status) && status!.remotes.map(({ tip }) => tip).join();
  const branch = status?.branch;
  useEffect(() => {
    if (open && pushed) void delivery.refreshGitHub();
  }, [delivery, open, threadId, branch, pushed]);

  const pending = github?.checks.some(({ state }) => state === 'pending') ?? false;
  useEffect(() => {
    if (!open || !pending || githubLoading) return;
    const timer = setTimeout(() => {
      if (!document.hidden) return void delivery.refreshGitHub();
      // Nobody is looking. Go on once somebody is.
      document.addEventListener('visibilitychange', again, { once: true });
    }, POLL_MS);
    const again = (): void => void delivery.refreshGitHub();
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', again);
    };
  }, [delivery, open, pending, githubLoading, github]);
  return delivery;
}
