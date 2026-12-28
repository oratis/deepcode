import { describe, expect, it } from 'vitest';

import { describeRemote, withoutCredentials } from './remote.js';

describe('describeRemote', () => {
  it.each([
    ['https://github.com/octo/app.git', 'https://github.com/octo/app.git', 'github.com'],
    ['https://me:token@github.com/octo/app', 'https://github.com/octo/app', 'github.com'],
    ['https://token@github.com/octo/app/', 'https://github.com/octo/app/', 'github.com'],
    ['git@github.com:octo/app.git', 'github.com:octo/app.git', 'github.com'],
    ['github.com:/octo/app.git', 'github.com:octo/app.git', 'github.com'],
    ['ssh://git@ssh.github.com:443/octo/app.git', undefined, 'github.com'],
    ['ssh://git@git.example.com:2222/octo/app.git', undefined, 'git.example.com'],
  ])('shows %s without what is secret', (url, address, host) => {
    const found = describeRemote(url)!;
    expect(found).toMatchObject({ host, repository: 'octo/app' });
    if (address) expect(found.address).toBe(address);
    expect(found.address).not.toMatch(/token|git@/);
  });

  it('knows a repository only by the form it has on GitHub', () => {
    expect(describeRemote('git@gitlab.example:group/sub/app.git')).toEqual({
      address: 'gitlab.example:group/sub/app.git',
      host: 'gitlab.example',
    });
    expect(describeRemote('https://github.com/../app')?.repository).toBeUndefined();
    expect(describeRemote('https://github.com/octo/app?x=/pulls')?.address).toBe(
      'https://github.com/octo/app',
    );
  });

  it.each([
    '/srv/app.git',
    './app.git',
    '../a:b',
    'C:\\app',
    'C:/app',
    'file:///srv/app.git',
    'ext::sh -c true',
    'ext::sh',
    'git://github.com/octo/app.git',
    'ssh://-oProxyCommand=true/octo/app',
    '-oProxyCommand=true:octo/app',
    'https://github.com/octo/app\nhttps://elsewhere.example/x',
    '',
  ])('refuses %j', (url) => {
    expect(describeRemote(url)).toBeUndefined();
  });
});

it('takes credentials out of messages', () => {
  expect(withoutCredentials("fatal: unable to access 'https://me:tok@github.com/o/r/': 403")).toBe(
    "fatal: unable to access 'https://github.com/o/r/': 403",
  );
});
