import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { createAppServer, type AppServerParts } from './run.js';
import { WebHost, type WebHostOptions } from './web-host.js';

export interface RunWebHostOptions extends AppServerParts {
  cwd: string;
  port?: number;
  /** Lets paired devices in. */
  remote?: WebHostOptions['remote'];
  /** Gets the address that opens the page. It has the token in it. */
  onReady: (address: string) => void;
  /** Ends the host, and the turns that still run. */
  signal: AbortSignal;
}

/** The app-server for browsers on this computer. See docs/web.md. */
export async function runWebHost(options: RunWebHostOptions): Promise<void> {
  const page = pageFolder();
  const { server, flush } = createAppServer(options, (event) => host.publish(event));
  const host: WebHost = new WebHost({
    handle: (request) => server.handle(request),
    ...{ page, cwd: options.cwd, port: options.port },
    remote: options.remote,
  });
  const address = await host.listen();
  try {
    options.onReady(`${address}#token=${host.token}`);
    await new Promise<void>((resolve) => {
      if (options.signal.aborted) resolve();
      options.signal.addEventListener('abort', () => resolve(), { once: true });
    });
  } finally {
    // The windows still see how their turns end.
    await host.drain();
    await server.shutdown();
    await host.close();
    await flush();
  }
}

/** Next to this file in the build, and next to the bundle in the npm package. */
function pageFolder(): string {
  const folder = ['./web/', '../web/']
    .map((path) => fileURLToPath(new URL(path, import.meta.url)))
    .find((path) => existsSync(`${path}main.js`));
  if (!folder) throw new Error('The web page is missing from this installation of DeepCode.');
  return folder;
}
