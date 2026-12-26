// What a remote's address says, in a form that can be shown: without the user
// name and token an https address may contain.

export interface RemoteAddress {
  address: string;
  host: string;
  /** `owner/name`, if the path has that form, as on GitHub. */
  repository?: string;
}

/**
 * Nothing for an address DeepCode doesn't push to. A folder on this computer is
 * one: Git would run the hooks of the repository there, outside the sandbox. So
 * is `ext::`, which is a command.
 */
export function describeRemote(url: string): RemoteAddress | undefined {
  // Two colons name a remote helper, a program.
  if (/^[\w+.-]+::/.test(url) || /[\0-\x20\x7f]/.test(url)) return undefined;
  if (/^[a-z][\w+.-]*:\/\//i.test(url)) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return undefined;
    }
    const scheme = parsed.protocol.replace(/^(?:git\+ssh|ssh\+git):$/, 'ssh:');
    if (!['https:', 'http:', 'ssh:'].includes(scheme)) return undefined;
    const port = parsed.port && `:${parsed.port}`;
    return described(parsed.hostname, parsed.pathname, `${scheme}//${parsed.hostname}${port}`);
  }
  // [user@]host:path. A slash before the colon makes it a folder.
  const [, host, path] = /^(?:[^/:@]+@)?([^/:@]+):(.+)$/s.exec(url) ?? [];
  // One letter is a drive on Windows.
  if (!host || !path || host.length === 1) return undefined;
  return described(host, `/${path.replace(/^\/+/, '')}`, host, ':');
}

function described(
  host: string,
  path: string,
  before: string,
  joint = '',
): RemoteAddress | undefined {
  if (!/^[a-z0-9][a-z0-9.-]*$/i.test(host)) return undefined;
  const plain = path.replace(/\/+$/, '').replace(/\.git$/, '');
  const [, repository] = /^\/([\w.-]+\/[\w.-]+)$/.exec(plain) ?? [];
  const dots = repository?.split('/').some((part) => /^\.+$/.test(part));
  return {
    address: `${before}${joint}${joint ? path.slice(1) : path}`,
    // GitHub's address for networks that only let the https port through.
    host: host.toLowerCase().replace(/^ssh\.github\.com$/, 'github.com'),
    ...(repository && !dots && { repository }),
  };
}

/** Git and gh repeat addresses in their messages, tokens included. */
export function withoutCredentials(message: string): string {
  return message.replace(/(\w:\/\/)[^/@\s'"]+@/g, '$1');
}
