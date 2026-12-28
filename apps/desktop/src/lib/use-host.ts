// Hooks over the optional parts of the app-server: what it serves, its
// needs-me queue, and its workspaces. Each stays empty, and makes no calls,
// while the server does not offer the feature.

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type {
  AttemptsReadResult,
  Goal,
  Job,
  McpServer,
  WorkspaceArchiveResult,
  WorkspaceCreateParams,
  WorkspaceRecord,
  WorkspaceStatusResult,
} from '@deepcode/protocol';
import { isGoing } from './attempts.js';
import { AttentionQueue, type AttentionState } from './attention-queue.js';
import { reasonOf } from './errors.js';
import type { DesktopAgentEvent, OptionalCapabilities } from './protocol-agent.js';
import { isSettling, isUsable, untilUsable } from './workspaces.js';

const NONE: OptionalCapabilities = {
  workspaces: false,
  attempts: false,
  goals: false,
  attention: false,
  changes: false,
  rewind: false,
  jobs: false,
  mcp: false,
  steering: false,
};

export function useCapabilities(): OptionalCapabilities {
  const [capabilities, setCapabilities] = useState(NONE);
  useEffect(() => {
    let mounted = true;
    const read = (): void => {
      window.deepcode
        .capabilities()
        // Unreachable is not "offers nothing"; the next connection asks again.
        .then((next) => mounted && setCapabilities(next))
        .catch(() => undefined);
    };
    read();
    const off = window.deepcode.agent.onEvent((raw) => {
      if ((raw as DesktopAgentEvent).kind === 'connected') read();
    });
    return () => {
      mounted = false;
      off();
    };
  }, []);
  return capabilities;
}

export interface Attention extends AttentionState {
  refresh: () => Promise<void>;
  /** Clear a finished or failed item. */
  clear: (id: string) => Promise<void>;
}

export function useAttention(enabled: boolean): Attention {
  const [queue] = useState(() => new AttentionQueue(() => window.deepcode.attention.list()));
  const state = useSyncExternalStore(queue.subscribe, queue.getState);
  useEffect(() => {
    if (!enabled) return;
    queue.reset();
    return window.deepcode.agent.onEvent((raw) => {
      const event = raw as DesktopAgentEvent;
      if (event.kind === 'attention') queue.changed(event.revision);
      else if (event.kind === 'connected' && event.reconnected) queue.reset();
    });
  }, [enabled, queue]);
  const refresh = useCallback(() => queue.refresh(), [queue]);
  const clear = useCallback(
    async (id: string) => {
      await window.deepcode.attention.ack({ id });
      await queue.refresh();
    },
    [queue],
  );
  return { ...state, refresh, clear };
}

export interface Jobs {
  /** Of every session, oldest first. */
  list: Job[];
  error: string | null;
  stop: (job: Pick<Job, 'threadId' | 'id'>) => Promise<void>;
}

/** What runs next to the conversations: open shells, commands and sub-agents. */
export function useJobs(enabled: boolean): Jobs {
  const [list, setList] = useState<Job[]>([]);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let latest = 0;
    const read = (): void => {
      const mine = ++latest;
      window.deepcode.jobs.list().then(
        (jobs) => {
          if (mine !== latest) return;
          setList(jobs);
          setError(null);
        },
        // The next change or connection asks again.
        (cause) => mine === latest && setError(reasonOf(cause)),
      );
    };
    read();
    const off = window.deepcode.agent.onEvent((raw) => {
      const { kind } = raw as DesktopAgentEvent;
      if (kind === 'jobs' || kind === 'connected') read();
    });
    return () => {
      latest = -1;
      off();
      setList([]);
      setError(null);
    };
  }, [enabled]);
  const stop = useCallback(async ({ threadId, id }: Pick<Job, 'threadId' | 'id'>) => {
    // What becomes of it is announced like any other change.
    await window.deepcode.jobs.stop({ threadId, jobId: id });
  }, []);
  return { list, error, stop };
}

export interface McpServers {
  /** `null` until read. */
  servers: McpServer[] | null;
  error: string | null;
  reconnect: (server: string) => Promise<void>;
}

/** The MCP servers of a session, or of its folder before the first message. */
export function useMcpServers(threadId: string | null, cwd: string): McpServers {
  const [servers, setServers] = useState<McpServer[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let latest = 0;
    const read = (): void => {
      const mine = ++latest;
      window.deepcode.mcp.list(threadId ? { threadId } : { cwd }).then(
        (next) => {
          if (mine !== latest) return;
          setServers(next);
          setError(null);
        },
        (cause) => mine === latest && setError(reasonOf(cause)),
      );
    };
    read();
    const off = window.deepcode.agent.onEvent((raw) => {
      const event = raw as DesktopAgentEvent;
      const mine = event.kind === 'mcp' && event.threadId === threadId;
      if (mine || event.kind === 'connected') read();
    });
    return () => {
      latest = -1;
      off();
      setServers(null);
      setError(null);
    };
  }, [threadId, cwd]);
  const reconnect = useCallback(
    async (server: string) => {
      // What becomes of it is announced like any other change.
      if (threadId) await window.deepcode.mcp.reconnect({ threadId, server });
    },
    [threadId],
  );
  return { servers, error, reconnect };
}

export interface SessionGoal {
  /** `null` if the session has none; undefined until read. */
  goal: Goal | null | undefined;
  error: string | null;
}

/** The goal of a session, as the server last told. */
export function useGoal(enabled: boolean, threadId: string | null): SessionGoal {
  const [state, setState] = useState<SessionGoal & { of: string | null }>({
    ...{ of: null, goal: undefined, error: null },
  });
  useEffect(() => {
    if (!enabled || !threadId) return;
    let latest = 0;
    const put = (next: SessionGoal): void => setState({ of: threadId, ...next });
    const read = (): void => {
      const mine = ++latest;
      window.deepcode.goals.read({ threadId }).then(
        ({ goal }) => mine === latest && put({ goal: goal ?? null, error: null }),
        (cause) => mine === latest && put({ goal: undefined, error: reasonOf(cause) }),
      );
    };
    read();
    const off = window.deepcode.agent.onEvent((raw) => {
      const event = raw as DesktopAgentEvent;
      if (event.kind === 'goal' && event.threadId === threadId) {
        latest++; // An answer that is still on its way is older.
        put({ goal: event.goal ?? null, error: null });
      } else if (event.kind === 'connected' && event.reconnected) read();
    });
    return () => {
      latest = -1;
      off();
    };
  }, [enabled, threadId]);
  // Without a thread there is none. What belongs to another one is not shown.
  if (!threadId) return { goal: null, error: null };
  return state.of === threadId ? state : { goal: undefined, error: null };
}

export interface ComparedAttempts {
  /** `null` until read. */
  compared: AttemptsReadResult | null;
  error: string | null;
  reload: () => Promise<void>;
}

const ATTEMPTS_POLL_MS = 5_000;

/** Read again when a turn of theirs ends, and now and then while one goes on. */
export function useAttempts(set: string): ComparedAttempts {
  const [compared, setCompared] = useState<AttemptsReadResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const request = useRef(0);
  const reload = useCallback(async () => {
    const mine = ++request.current;
    try {
      const next = await window.deepcode.attempts.read({ set });
      if (mine !== request.current) return;
      setCompared(next);
      setError(null);
    } catch (cause) {
      if (mine === request.current) setError(reasonOf(cause));
    }
  }, [set]);
  useEffect(() => {
    void reload();
    return () => {
      request.current++;
    };
  }, [reload]);
  const threads = compared?.attempts.map(({ threadId }) => threadId).join('\n');
  useEffect(
    () =>
      window.deepcode.agent.onEvent((raw) => {
        const event = raw as DesktopAgentEvent;
        const theirs = event.kind === 'turn_done' && threads?.split('\n').includes(event.threadId);
        if (theirs || (event.kind === 'connected' && event.reconnected)) void reload();
      }),
    [threads, reload],
  );
  // Not at an interval: reading several folders can take longer than that.
  const going = compared?.attempts.some(isGoing) ?? false;
  useEffect(() => {
    if (!going) return;
    const timer = setTimeout(() => void reload(), ATTEMPTS_POLL_MS);
    return () => clearTimeout(timer);
  }, [going, compared, error, reload]);
  return { compared, error, reload };
}

export interface Workspaces {
  list: WorkspaceRecord[];
  /** By workspace id; absent until read. */
  status: Record<string, WorkspaceStatusResult>;
  error: string | null;
  reload: () => Promise<void>;
  /** Resolves once a session can start in it. */
  create: (params: WorkspaceCreateParams) => Promise<WorkspaceRecord>;
  archive: (workspaceId: string) => Promise<WorkspaceArchiveResult>;
}

const POLL_MS = 8_000;
const SETTLING_POLL_MS = 1_500;

/** `refreshKey` moves when a turn ended, which is when files may have changed. */
export function useWorkspaces(enabled: boolean, refreshKey: unknown): Workspaces {
  const [list, setList] = useState<WorkspaceRecord[]>([]);
  const [status, setStatus] = useState<Record<string, WorkspaceStatusResult>>({});
  const [error, setError] = useState<string | null>(null);
  const request = useRef(0);

  const reload = useCallback(async () => {
    const mine = ++request.current;
    try {
      const next = await window.deepcode.workspaces.list();
      if (mine !== request.current) return;
      setList(next);
      setError(null);
    } catch (cause) {
      if (mine === request.current) setError(reasonOf(cause));
    }
  }, []);

  const settling = list.some(isSettling);
  useEffect(() => {
    if (!enabled) return;
    void reload();
    const timer = setInterval(() => void reload(), settling ? SETTLING_POLL_MS : POLL_MS);
    return () => clearInterval(timer);
  }, [enabled, reload, settling, refreshKey]);

  // Each reading runs Git, so ask when something may have changed and one at a
  // time, not on every poll.
  const usable = list
    .filter(isUsable)
    .map(({ id }) => id)
    .join('\n');
  useEffect(() => {
    if (!usable) return;
    let current = true;
    void (async () => {
      for (const workspaceId of usable.split('\n')) {
        const next = await window.deepcode.workspaces.status({ workspaceId }).catch(() => null);
        if (!current) return;
        if (next) setStatus((known) => ({ ...known, [workspaceId]: next }));
      }
    })();
    return () => {
      current = false;
    };
  }, [usable, refreshKey]);

  const create = useCallback(
    async (params: WorkspaceCreateParams) => {
      try {
        const created = await window.deepcode.workspaces.create(params);
        return await untilUsable(created, () => window.deepcode.workspaces.list());
      } finally {
        await reload();
      }
    },
    [reload],
  );
  const archive = useCallback(
    async (workspaceId: string) => {
      try {
        return await window.deepcode.workspaces.archive({ workspaceId });
      } finally {
        await reload();
      }
    },
    [reload],
  );
  return { list, status, error, reload, create, archive };
}
