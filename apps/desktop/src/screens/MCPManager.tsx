// MCP server manager — design-aligned per spec screen #15.
// The servers a session has, whether they are connected, and why not.

import { useState, type JSX } from 'react';
import type { McpServer } from '@deepcode/protocol';
import { Badge, type BadgeKind } from '../components/Badge.js';
import { Card, Screen, SectionTitle } from '../components/Screen.js';
import { reasonOf } from '../lib/errors.js';
import { rich, t, type Phrase } from '../lib/i18n.js';
import { useMcpServers } from '../lib/use-host.js';

const STATES: Record<McpServer['state'], { kind: BadgeKind; label: Phrase; hint?: Phrase }> = {
  connected: { kind: 'ok', label: '● connected' },
  connecting: { kind: 'info', label: '… connecting' },
  failed: { kind: 'err', label: '✕ failed', hint: 'Tried again with your next message.' },
  idle: { kind: 'info', label: '○ not connected', hint: 'Connected with your next message.' },
  off: { kind: 'warn', label: '○ switched off', hint: 'A setting in settings.json leaves it out.' },
  untrusted: { kind: 'warn', label: '○ not trusted' },
};

const EXAMPLE_JSON = `{
  "mcpServers": {
    "filesystem": {
      "command": "npx",
      "args": ["@modelcontextprotocol/server-filesystem", "/tmp"]
    }
  }
}`;

interface McpManagerProps {
  /** The session on screen, once it has had a message. */
  threadId: string | null;
  cwd: string;
}

export function MCPManagerScreen({ threadId, cwd }: McpManagerProps): JSX.Element {
  const { servers, error, reconnect } = useMcpServers(threadId, cwd);

  return (
    <Screen
      title={t('MCP servers')}
      subtitle={
        servers === null
          ? undefined
          : servers.length === 0
            ? t('none configured')
            : t('{connected} of {count} connected', {
                connected: servers.filter(({ state }) => state === 'connected').length,
                count: servers.length,
              })
      }
    >
      <div style={{ maxWidth: 820, margin: '0 auto' }}>
        {error && (
          <p role="alert" style={{ color: 'var(--error)' }}>
            {t('Could not read the MCP servers: {reason}', { reason: error })}
          </p>
        )}
        {!servers && !error && (
          <p role="status" className="muted">
            {t('Loading…')}
          </p>
        )}
        {servers && (
          <Card title={t('In this session')} flush padding={0}>
            {servers.length === 0 ? (
              <div className="mcp-none">
                {t('No MCP servers configured.')}
                <p>
                  {rich('Add the snippet below to {file}. It counts from your next message.', {
                    file: <code>~/.deepcode/settings.json</code>,
                  })}
                </p>
              </div>
            ) : (
              <ul className="mcp-servers">
                {servers.map((server) => (
                  <ServerRow
                    key={server.name}
                    server={server}
                    onReconnect={threadId ? () => reconnect(server.name) : undefined}
                  />
                ))}
              </ul>
            )}
          </Card>
        )}

        <Card title={t('Example settings snippet')}>
          <pre className="mcp-output">{EXAMPLE_JSON}</pre>
        </Card>

        <SectionTitle>{t('About MCP')}</SectionTitle>
        <div style={{ fontSize: 11, color: 'var(--text-3)', lineHeight: 1.6 }}>
          {t(
            'Model Context Protocol servers give the agent more tools, resources and prompts. They stay connected between the messages of a session, run with your rights and outside the sandbox, and end with the session.',
          )}
        </div>
      </div>
    </Screen>
  );
}

function ServerRow({
  server,
  onReconnect,
}: {
  server: McpServer;
  onReconnect?: () => Promise<void>;
}): JSX.Element {
  const { name, source, state, tools, error, output } = server;
  const [refused, setRefused] = useState<string | null>(null);
  const { kind, label, hint } = STATES[state];
  const again = state === 'failed' || state === 'idle';
  return (
    <li>
      <div className="mcp-server">
        <b>{name}</b>
        <Badge kind={kind}>{t(label)}</Badge>
        {source === 'plugin' && <span className="muted">{t('from a plugin')}</span>}
        {tools !== undefined && (
          <span className="muted">{t('{count} tools', { count: tools })}</span>
        )}
        {onReconnect && (again || state === 'connected') && (
          <button
            type="button"
            className="btn btn-secondary"
            aria-label={t(again ? 'Connect {name}' : 'Reconnect {name}', { name })}
            onClick={() => {
              setRefused(null);
              onReconnect().catch((cause: unknown) => setRefused(reasonOf(cause)));
            }}
          >
            {t(again ? 'Connect' : 'Reconnect')}
          </button>
        )}
      </div>
      {error && <p className="mcp-error">{error}</p>}
      {refused && (
        <p className="mcp-error" role="alert">
          {refused}
        </p>
      )}
      {output && state !== 'connected' && (
        <details open={state === 'failed'}>
          <summary>{t('What the server said')}</summary>
          <pre className="mcp-output">{output}</pre>
        </details>
      )}
      {state === 'untrusted' ? (
        <p className="muted">
          {rich('Only this project asks for it. Run {command} in its folder if you trust it.', {
            command: <code>deepcode trust</code>,
          })}
        </p>
      ) : (
        hint && <p className="muted">{t(hint)}</p>
      )}
    </li>
  );
}
