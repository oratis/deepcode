import { describe, expect, it } from 'vitest';

import { localAddress } from './address.js';

describe('localAddress', () => {
  it.each([
    ['  ➜  Local:   http://localhost:\x1b[1m5173\x1b[22m/\n', 'http://localhost:5173/'],
    ['Serving HTTP on 0.0.0.0 port 8000 (http://0.0.0.0:8000/) ...', 'http://localhost:8000/'],
    ['Listening on http://[::]:3000', 'http://localhost:3000/'],
    ['ready at http://[::1]:3000', 'http://[::1]:3000/'],
    ['Open http://127.0.0.1:8888/lab?token=abc.', 'http://127.0.0.1:8888/lab?token=abc'],
    [
      'app: https://shop.localhost:8443/a, admin: http://localhost:1/',
      'https://shop.localhost:8443/a',
    ],
    ['Network: http://192.168.1.2:5173/ Local: http://localhost:5173/', 'http://localhost:5173/'],
  ])('%j', (text, expected) => expect(localAddress(text)).toBe(expected));

  it.each([
    'nothing here',
    'http://example.com:3000/',
    // These lead somewhere else.
    'http://localhost.example.com/',
    'http://localhost:80@example.com/',
    'http://localhost@example.com/',
    'http://127.0.0.1.example.com/',
    'http://localhost:99999/',
    'ftp://localhost:21/',
    'xhttp://localhost:3000',
  ])('finds none in %j', (text) => expect(localAddress(text)).toBeUndefined());

  it('is quick with a lot of text', () => {
    const before = performance.now();
    localAddress('http://localhost:'.repeat(4_000) + 'x'.repeat(64_000));
    expect(performance.now() - before).toBeLessThan(500);
  });
});
