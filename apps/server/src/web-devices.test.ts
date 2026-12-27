import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, expect, it } from 'vitest';

import { PAIRING_MS, WebDevices } from './web-devices.js';

const DAY = 24 * 60 * 60_000;
let home: string;
let devices: WebDevices;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'dc-devices-'));
  devices = new WebDevices(home);
});
afterEach(() => rm(home, { recursive: true, force: true }));

const file = () => join(home, 'web-devices.json');
const pair = async (name = 'Phone', now?: number) =>
  (await devices.pair(await devices.offer(now), name, now))!;

it('lets one device in with one code, and knows it again by its secret', async () => {
  const code = await devices.offer();
  // Another process made it, as `deepcode web pair` does.
  const { device, secret } = (await new WebDevices(home).pair(code, 'Phone'))!;
  expect(await devices.find(secret)).toEqual(device);
  expect(await devices.pair(code, 'Thief')).toBeUndefined();
  expect(await devices.list()).toEqual([device]);
  for (const wrong of ['', '.', device.id, `${device.id}.`, `${device.id}.x`, `${secret}x`, code])
    expect(await devices.find(wrong)).toBeUndefined();
  const other = await pair('Tablet');
  const mixed = `${device.id}.${other.secret.split('.')[1]}`;
  expect(await devices.find(mixed)).toBeUndefined();
});

it('lets only one in when two show the same code at once', async () => {
  const code = await devices.offer();
  const both = await Promise.all([devices.pair(code, 'A'), new WebDevices(home).pair(code, 'B')]);
  expect(both.filter(Boolean)).toHaveLength(1);
  expect(await devices.list()).toHaveLength(1);
});

it('takes no code that is old, replaced or made up', async () => {
  const now = Date.now();
  expect(await devices.pair('', 'x')).toBeUndefined();
  const late = await devices.offer(now);
  expect(await devices.pair(late, 'x', now + PAIRING_MS + 1)).toBeUndefined();
  const first = await devices.offer(now);
  const second = await devices.offer(now);
  expect(await devices.pair(first, 'x', now)).toBeUndefined();
  expect(await devices.pair(`${second}x`, 'x', now)).toBeUndefined();
  expect(await devices.pair(second, 'x', now + PAIRING_MS)).toBeDefined();
});

it('keeps no secret, and lets nobody else read the file', async () => {
  await writeFile(file(), JSON.stringify({ devices: [] }));
  await chmod(file(), 0o644);
  const { secret } = await pair();
  const code = await devices.offer();
  const text = await readFile(file(), 'utf8');
  expect(text).not.toContain(secret.split('.')[1]);
  expect(text).not.toContain(code);
  if (process.platform !== 'win32') expect((await stat(file())).mode & 0o777).toBe(0o600);
});

it('forgets one device, or all of them with the code that nobody used', async () => {
  const [one, two] = [await pair('One'), await pair('Two')];
  const code = await devices.offer();
  expect(await devices.forget('nobody')).toEqual([]);
  expect(await devices.forget(one.device.id)).toEqual([one.device]);
  expect(await devices.find(one.secret)).toBeUndefined();
  expect(await devices.paired(one.device.id)).toBe(false);
  expect(await devices.find(two.secret)).toBeDefined();
  expect(await devices.forget('all')).toEqual([two.device]);
  expect(await devices.pair(code, 'Three')).toBeUndefined();
});

it('forgets a device that stays away for a month, and no other', async () => {
  const now = Date.now();
  const { secret } = await pair('Phone', now);
  expect(await devices.find(secret, now + 29 * DAY)).toBeDefined();
  // That was a use, so the month begins again.
  expect(await devices.find(secret, now + 58 * DAY)).toBeDefined();
  expect(await devices.find(secret, now + 89 * DAY)).toBeUndefined();
});

it('lets nobody in while its file is damaged, and leaves it alone', async () => {
  const { secret, device } = await pair();
  const whole = await readFile(file(), 'utf8');
  for (const damaged of [
    '',
    '{',
    'null',
    '{}',
    '{"devices":{}}',
    '{"devices":[null]}',
    whole.replace(/"hash": "[0-9a-f]/, '"hash": "'),
    whole.replace(/"usedAt": "[^"]*"/, '"usedAt": "never"'),
    JSON.stringify({ devices: [], offer: { hash: '', until: 'never' } }),
  ]) {
    await writeFile(file(), damaged);
    await expect(devices.find(secret), damaged).rejects.toThrow('is damaged');
    await expect(devices.paired(device.id)).rejects.toThrow('is damaged');
    await expect(devices.offer()).rejects.toThrow('is damaged');
    expect(await readFile(file(), 'utf8')).toBe(damaged);
  }
});

it('takes the name of a device as one short line', async () => {
  for (const [name, kept] of [
    ['  Living room\tTablet\n2 ', 'Living roomTablet2'],
    ['\u001b[2J\u202egnp.exe', '[2Jgnp.exe'],
    ['', 'Device'],
    ['手机 📱', '手机'],
    ['x'.repeat(100), 'x'.repeat(40)],
  ])
    expect((await pair(name)).device.name).toBe(kept);
});

it('has room for twenty', async () => {
  for (let n = 0; n < 20; n++) await pair();
  const code = await devices.offer();
  await expect(devices.pair(code, 'One more')).rejects.toThrow('20 devices are paired');
  const [first] = await devices.list();
  await devices.forget(first!.id);
  expect(await devices.pair(code, 'One more')).toBeDefined();
});
