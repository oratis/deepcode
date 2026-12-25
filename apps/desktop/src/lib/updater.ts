// App updates, from the signed feed on GitHub Releases.
//
// Installing replaces the running app's files and relaunching ends its turns,
// so neither happens while a turn runs. What happens without being asked is the
// user's choice: everything up to the relaunch, only the check, or nothing.
//
// Privacy: one JSON fetch to the GitHub releases endpoint per check.

import { check, type Update } from '@tauri-apps/plugin-updater';
import { reasonOf } from './errors.js';
import type { UpdatePolicy } from './preferences.js';

export type UpdateState =
  | { phase: 'none' }
  /** Found, and left to the user. */
  | { phase: 'available'; version: string }
  | { phase: 'downloading'; version: string; asked: boolean }
  /** Downloaded and verified; installed once no turn runs. */
  | { phase: 'waiting'; version: string }
  | { phase: 'installing'; version: string }
  /** Installed; the next launch runs it. */
  | { phase: 'ready'; version: string }
  | { phase: 'failed'; version: string; reason: string; asked: boolean };

export class Updater {
  private state: UpdateState = { phase: 'none' };
  private readonly listeners = new Set<() => void>();
  private update: Update | null = null;
  private started = false;
  private busy = false;
  private whenIdle: Array<() => void> = [];

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly getState = (): UpdateState => this.state;

  /** Whether any turn runs, in whichever session. */
  setBusy(busy: boolean): void {
    this.busy = busy;
    if (!busy) for (const resume of this.whenIdle.splice(0)) resume();
  }

  /** What the policy allows at launch. Later calls do nothing. */
  async start(policy: UpdatePolicy): Promise<void> {
    if (this.started) return;
    this.started = true;
    if (policy === 'off') return;
    try {
      if ((await this.check()) && policy === 'auto') await this.install({ asked: false });
    } catch (error) {
      // Offline, or nothing released yet: not worth a word at launch.
      console.warn('[updater] check failed:', reasonOf(error));
    }
  }

  /** The version that is there to install, or null when this one is current. */
  async check(): Promise<string | null> {
    // A second check would replace the one being downloaded or installed.
    if (this.update && this.state.phase !== 'available' && this.state.phase !== 'failed')
      return this.update.version;
    const update = await check();
    if (!update) return null;
    this.update = update;
    this.set({ phase: 'available', version: update.version });
    return update.version;
  }

  /** Download, wait for running turns to end, install. */
  async install({ asked = true }: { asked?: boolean } = {}): Promise<void> {
    const { update } = this;
    if (!update || (this.state.phase !== 'available' && this.state.phase !== 'failed')) return;
    const { version } = update;
    try {
      this.set({ phase: 'downloading', version, asked });
      await update.download(); // Rejects unless the signature is good.
      if (this.busy) {
        this.set({ phase: 'waiting', version });
        await new Promise<void>((resume) => this.whenIdle.push(resume));
      }
      this.set({ phase: 'installing', version });
      await update.install();
      this.set({ phase: 'ready', version });
    } catch (error) {
      console.warn('[updater]', reasonOf(error));
      this.set({ phase: 'failed', version, reason: reasonOf(error), asked });
    }
  }

  private set(state: UpdateState): void {
    this.state = state;
    for (const listener of this.listeners) listener();
  }
}

export const updater = new Updater();

/** Start the installed version. Ends this process and every turn in it. */
export async function relaunchNow(): Promise<void> {
  const { relaunch } = await import('@tauri-apps/plugin-process');
  await relaunch();
}
