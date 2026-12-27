// Turns that no client begins: a message of another session, the next turn of a goal.

/** Rejects as soon as the signal does, whatever the promise does. */
export function unless<T>(signal: AbortSignal, promise: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const stop = (): void => reject(signal.reason as Error);
    if (signal.aborted) stop();
    signal.addEventListener('abort', stop, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

/**
 * After a turn, the user's own messages go first: a client with some in line
 * sends the next one when it hears that the turn is over.
 */
export const USERS_FIRST_MS = 1_000;

/**
 * Begin a turn in a session as soon as there is none. `running` resolves when
 * the turn that runs there is over, and is undefined if none does.
 */
export async function whenFree<T>(
  running: () => Promise<void> | undefined,
  start: () => Promise<T>,
  signal: AbortSignal,
  usersFirstMs = USERS_FIRST_MS,
): Promise<T> {
  for (;;) {
    for (let over = running(); over; over = running()) {
      await unless(signal, over);
      await unless(signal, new Promise((done) => setTimeout(done, usersFirstMs)));
    }
    signal.throwIfAborted();
    try {
      // To its end, even if the signal comes: then the turn is there.
      return await start();
    } catch (error) {
      // The user was faster.
      if (!running()) throw error;
    }
  }
}
