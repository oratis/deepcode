import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { qrCode, qrText } from './qr.js';

const link = `https://my-mac.example/#pair=${'aZ0_-9'.repeat(50)}`;
const rows = (code: boolean[][]) =>
  code.map((row) => row.map((dark) => (dark ? '#' : '.')).join(''));

describe('qrCode', () => {
  // All of these were read back with the detector of macOS (CIDetectorTypeQRCode).
  it.each([
    [17, 21, 'b2d16f3794d81832'],
    [32, 25, 'bb2e2c2e65e737f0'],
    [53, 29, '9fb2cbbdbc2b84b4'],
    [78, 33, '52a3da129c647955'],
    [106, 37, '4c16bab31c3bbcbf'],
    [134, 41, 'bfb3b55290fd2ad5'],
    [154, 45, 'a1685a23d7f9422f'],
    [192, 49, '2adbac23fde5ccdd'],
    [230, 53, '76de3fc06a267cbc'],
    [271, 57, 'ac80a4b57d0b7d8e'],
  ])('%i bytes: %i modules, as they were read by a camera', (length, size, hash) => {
    const code = qrCode(link.slice(0, length))!;
    expect(code).toHaveLength(size);
    const all = createHash('sha256').update(rows(code).join('\n')).digest('hex');
    expect(all.slice(0, 16)).toBe(hash);
  });

  it('takes no more than it has room for', () => {
    expect(qrCode('x'.repeat(271))).toHaveLength(57);
    expect(qrCode('x'.repeat(272))).toBeUndefined();
    // Bytes, not characters.
    expect(qrCode('中'.repeat(91))).toBeUndefined();
  });
});

it('draws two rows in each line, with a quiet zone, dark on light', () => {
  const lines = qrText(qrCode('x')!).split('\n');
  expect(lines).toHaveLength(15);
  for (const line of lines) {
    expect(line.startsWith('\x1b[30;107m')).toBe(true);
    expect(line.endsWith('\x1b[0m')).toBe(true);
    expect([...line.slice(9, -4)]).toHaveLength(29);
  }
  // The top edge of the two finder patterns.
  expect(lines[2]!.slice(9, -4)).toMatch(/^ {4}█▀▀▀▀▀█.*█▀▀▀▀▀█ {4}$/);
});
