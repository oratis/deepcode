import { beforeEach, describe, expect, it, vi } from 'vitest';

const { check } = vi.hoisted(() => ({ check: vi.fn() }));
vi.mock('@tauri-apps/plugin-updater', () => ({ check }));

import { Updater } from './updater.js';

/** An update whose steps are finished by hand. */
function release(version = '0.7.0') {
  const step = () => {
    let done!: () => void;
    let fail!: (error: Error) => void;
    const promise = new Promise<void>((resolve, reject) => {
      done = resolve;
      fail = reject;
    });
    return { run: vi.fn(() => promise), done, fail };
  };
  const download = step();
  const install = step();
  check.mockResolvedValue({ version, download: download.run, install: install.run });
  return { download, install };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('Updater', () => {
  beforeEach(() => {
    check.mockReset();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  it('does not install while a turn runs, and does once it is over', async () => {
    const { download, install } = release();
    const updater = new Updater();
    updater.setBusy(true);
    void updater.start('auto');
    await settle();
    expect(updater.getState()).toMatchObject({ phase: 'downloading', asked: false });
    download.done();
    await settle();
    expect(updater.getState().phase).toBe('waiting');
    expect(install.run).not.toHaveBeenCalled();

    updater.setBusy(false);
    await settle();
    expect(install.run).toHaveBeenCalledOnce();
    expect(updater.getState().phase).toBe('installing');
    install.done();
    await settle();
    expect(updater.getState()).toEqual({ phase: 'ready', version: '0.7.0' });
  });

  it('offers no relaunch when the signature or the installation fails', async () => {
    for (const broken of ['download', 'install'] as const) {
      const steps = release();
      const updater = new Updater();
      void updater.start('auto');
      await settle();
      if (broken === 'install') steps.download.done();
      steps[broken].fail(new Error('signature verification failed'));
      await settle();
      expect(updater.getState()).toMatchObject({
        phase: 'failed',
        asked: false,
        reason: 'signature verification failed',
      });
      expect(steps.install.run).toHaveBeenCalledTimes(broken === 'install' ? 1 : 0);
    }
  });

  it('does only what the policy allows', async () => {
    const { download } = release();
    const off = new Updater();
    await off.start('off');
    expect(check).not.toHaveBeenCalled();

    const ask = new Updater();
    await ask.start('check');
    expect(ask.getState()).toEqual({ phase: 'available', version: '0.7.0' });
    expect(download.run).not.toHaveBeenCalled();
    void ask.install();
    expect(ask.getState()).toMatchObject({ phase: 'downloading', asked: true });
  });

  it('starts one installation, however often it is asked', async () => {
    const { download } = release();
    const updater = new Updater();
    await updater.start('check');
    void updater.install();
    void updater.install();
    await expect(updater.check()).resolves.toBe('0.7.0');
    expect(download.run).toHaveBeenCalledOnce();
    expect(check).toHaveBeenCalledOnce();
  });

  it('is quiet at launch without a network, and says so when asked', async () => {
    check.mockRejectedValue(new Error('offline'));
    const updater = new Updater();
    await updater.start('auto');
    expect(updater.getState()).toEqual({ phase: 'none' });
    await expect(updater.check()).rejects.toThrow('offline');
  });

  it('knows when this version is current', async () => {
    check.mockResolvedValue(null);
    await expect(new Updater().check()).resolves.toBeNull();
  });
});
