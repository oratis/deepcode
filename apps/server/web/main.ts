// The page of `deepcode web`: the sessions, the one that is open, and what waits
// for an answer. It keeps no state of its own that the host does not have, so
// it can be reloaded, or opened in a second window, at any time.
//
// Whatever comes from the host is set as text, never as HTML.

import type { ResultCard } from '@deepcode/core/dist/tools/presentation.js';
import {
  isBlocking,
  ProtocolClient,
  UnauthorizedError,
  WebConnection,
  type ApprovalDecision,
  type AttentionItem,
  type InitializeResult,
  type ProtocolEvent,
  type ProtocolRequester,
  type ThreadListEntry,
  type ThreadSnapshot,
} from '@deepcode/protocol';

import { apply, fromThread, target, type Entry } from './timeline.js';
import { language, t, type Word } from './words.js';

const TOKEN = 'deepcode.token';
const SECRET = 'deepcode.secret';
/** Of a paired device. It outlives the window, and the host. */
const DEVICE = 'deepcode.device';
/** As in the core: a payment is allowed on the computer itself. */
const PAYMENT = 'payment.send';

let host: InitializeResult;
let sessions: ThreadListEntry[] = [];
let waiting: AttentionItem[] = [];
let owners: Record<string, string | null> = {};
let online = true;
let lost = false;
let problem = '';
/** The host doesn't let this window in any more. */
let over = false;
/** The session on screen. `reading` counts reads, so that a late answer is dropped. */
let open: { thread: ThreadSnapshot; entries: Entry[]; turnId?: string } | undefined;
let reading = 0;
/**
 * What the running turns did so far, by session. A thread has the items of a
 * turn only once it is over; until then they come as events. `partial` means
 * that the first of them were lost, with the question among them.
 */
const live = new Map<string, { turnId: string; entries: Entry[]; partial?: true }>();

const hash = new URLSearchParams(location.hash.slice(1));
if (hash.has('token')) {
  sessionStorage.setItem(TOKEN, hash.get('token')!);
  sessionStorage.removeItem(SECRET);
  // Out of the address bar and the history.
  history.replaceState(null, '', location.pathname);
}

if (hash.has('pair')) {
  for (const key of [TOKEN, SECRET]) sessionStorage.removeItem(key);
  history.replaceState(null, '', location.pathname);
}

const connection = new WebConnection({
  url: `${location.origin}/`,
  get token() {
    return sessionStorage.getItem(TOKEN) ?? localStorage.getItem(DEVICE) ?? undefined;
  },
  secret: sessionStorage.getItem(SECRET) ?? undefined,
  onSecret: (secret) => sessionStorage.setItem(SECRET, secret),
  onOnline: (now) => {
    const back = now && !online;
    online = now;
    // Whatever failed meanwhile is read again.
    if (back) void update(refresh);
    render();
  },
  onGap: () => {
    lost = open?.turnId !== undefined;
    // The host sends what the running turns did once more.
    live.clear();
    void update(refresh);
  },
  fetch: (input, init) => fetch(input, init),
});
const client = new ProtocolClient(connection);

const request: ProtocolRequester = (method, ...params) => client.request(method, ...params);

/** Runs what a button does, and says what went wrong. */
function act(work: () => Promise<unknown>): Promise<void> {
  problem = '';
  return update(work);
}

/** The same for what nobody asked for: the last problem stays on screen. */
async function update(work: () => Promise<unknown>): Promise<void> {
  try {
    await work();
  } catch (error) {
    // The code in front of it is for programs.
    if (online)
      problem = (error instanceof Error ? error.message : String(error)).replace(/^[a-z_]+: /, '');
  }
  render();
}

/** This window answers and stops, and nothing else. */
const isApprover = (): boolean => host.host?.role === 'approver';

// ── State ────────────────────────────────────────────────────────────────

async function readList(): Promise<void> {
  if (isApprover()) return readWaiting();
  const [list] = await Promise.all([request('thread/list'), readWaiting()]);
  sessions = list.threads;
}

async function refresh(): Promise<void> {
  await readList();
  if (open) await read(open.thread.id);
}

async function readWaiting(): Promise<void> {
  waiting = (await request('attention/list')).items;
}

async function read(threadId: string): Promise<void> {
  const mine = ++reading;
  const thread = isApprover()
    ? await request('thread/read', { threadId })
    : await request('thread/resume', { threadId });
  if (mine !== reading) return;
  if (!thread) {
    // What came as events stays on screen.
    if (open?.thread.id !== threadId) problem = t('Nothing waits for you in this session.');
    return;
  }
  const running = thread.turns.find(({ status }) => status === 'in_progress');
  open = { thread, entries: fromThread(thread), turnId: running?.id };
  // The thread has all of a turn that is over.
  if (live.get(threadId)?.turnId !== running?.id) live.delete(threadId);
  for (const item of isApprover() ? [] : waiting)
    if (item.threadId === threadId && (item.kind === 'finished' || item.kind === 'failed'))
      void request('attention/ack', { id: item.id }).catch(() => undefined);
}

function receive(event: ProtocolEvent): void {
  if (event.type === 'attention.changed') {
    void update(readWaiting);
    return;
  }
  if (event.type === 'thread.owner') {
    owners = { ...owners, [event.threadId]: event.client };
    schedule();
    return;
  }
  if (event.type === 'thread.started') {
    void update(readList);
    return;
  }
  if (!('threadId' in event)) return;
  const { threadId } = event;
  if (event.type === 'turn.started') live.set(threadId, { turnId: event.turn.id, entries: [] });
  else if ('turnId' in event && live.get(threadId)?.turnId !== event.turnId)
    live.set(threadId, { turnId: event.turnId, entries: [], partial: true });
  const running = live.get(threadId);
  if (running) running.entries = apply(running.entries, event);
  const mine = open?.thread.id === threadId ? open : undefined;
  if (event.type === 'turn.started') {
    if (mine) mine.turnId = event.turn.id;
  } else if (
    event.type === 'turn.completed' ||
    event.type === 'turn.interrupted' ||
    event.type === 'turn.failed'
  ) {
    delete owners[threadId];
    if (!mine) {
      live.delete(threadId);
      void update(readList);
      return;
    }
    if (mine.turnId === event.turn.id) mine.turnId = undefined;
    lost = false;
    // From here on the thread itself has everything. Until it is read, the
    // events stay on screen.
    void update(refresh);
    return;
  }
  if (mine) schedule();
}

async function show(threadId: string | undefined): Promise<void> {
  problem = '';
  lost = false;
  if (threadId) return act(() => read(threadId));
  reading++;
  open = undefined;
  await act(readList);
}

/** The session is in the address, so that Back and a bookmark work. */
function go(threadId?: string): void {
  history.pushState(null, '', threadId ? `#session=${encodeURIComponent(threadId)}` : '#');
  void show(threadId);
}

const addressed = (): string | undefined =>
  new URLSearchParams(location.hash.slice(1)).get('session') ?? undefined;

// ── Drawing ──────────────────────────────────────────────────────────────

type Child = Node | string | false | undefined;

function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<Omit<HTMLElementTagNameMap[K], 'children'>> & { label?: string } = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  const { label, ...rest } = props;
  Object.assign(element, rest);
  if (label) element.setAttribute('aria-label', label);
  element.append(...children.filter((child): child is Node | string => !!child));
  return element;
}

const button = (text: string, onclick: () => void, className = ''): HTMLButtonElement =>
  h('button', { type: 'button', className, onclick }, text);

const detailsOf = (element: HTMLElement): HTMLDetailsElement | null =>
  element instanceof HTMLDetailsElement ? element : element.querySelector('details');

/** Replaces only what changed, so that open details and a selection survive. */
function sync<T>(parent: HTMLElement, items: readonly T[], draw: (item: T) => HTMLElement): void {
  const drawn = parent as HTMLElement & { items?: readonly T[] };
  const before = drawn.items ?? [];
  while (parent.children.length > items.length) parent.lastElementChild!.remove();
  items.forEach((item, index) => {
    const old = parent.children[index] as HTMLElement | undefined;
    if (old && before[index] === item) return;
    const next = draw(item);
    if (!old) return void parent.append(next);
    const [closed, was] = [detailsOf(next), detailsOf(old)];
    if (closed && was) closed.open = was.open;
    old.replaceWith(next);
  });
  drawn.items = items;
}

const parts = {
  head: h('header'),
  notices: h('div', { className: 'notices' }),
  list: h('nav', { label: t('Sessions') }),
  timeline: h('div', { className: 'timeline', role: 'log' }),
  waiting: h('div', { className: 'waiting' }),
  composer: h('form', { className: 'composer' }),
};
const text = h('textarea', { rows: 3, label: t('Message') });
const mode = h(
  'select',
  { label: t('Mode') },
  ...(
    [
      ['', 'Mode from the settings'],
      ['default', 'Ask before changes'],
      ['acceptEdits', 'Accept edits'],
      ['plan', 'Plan only'],
    ] as const
  ).map(([value, word]) => h('option', { value }, t(word))),
);
const send = h('button', { type: 'submit', className: 'primary' }, t('Send'));
const stop = button(t('Stop'), () => {
  const { thread, turnId } = open!;
  if (turnId) void act(() => request('turn/interrupt', { threadId: thread.id, turnId }));
});
parts.composer.append(text, h('div', { className: 'actions' }, mode, stop, send));
parts.composer.onsubmit = (event) => {
  event.preventDefault();
  void say();
};
text.onkeydown = (event) => {
  // On a phone there is no Shift to start a new line with.
  if (matchMedia('(pointer: coarse)').matches) return;
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
  event.preventDefault();
  void say();
};
document.documentElement.lang = language;

let sending = false;
async function say(): Promise<void> {
  const said = text.value.trim();
  if (!said || !open || send.disabled) return;
  const { thread, turnId } = open;
  sending = true;
  render();
  await act(async () => {
    if (turnId) {
      const params = { threadId: thread.id, turnId, messageId: crypto.randomUUID(), text: said };
      const { accepted } = await request('turn/steer', params);
      if (!accepted) throw new Error(t('The turn that ran had already ended.'));
    } else {
      const input = { text: said, ...(mode.value && { mode: mode.value }) };
      await request('turn/start', { threadId: thread.id, input });
    }
    text.value = '';
  }).finally(() => (sending = false));
  render();
}

let scheduled = false;
/** Many events come at once; one frame is enough for them. */
function schedule(): void {
  if (scheduled) return;
  scheduled = true;
  requestAnimationFrame(() => {
    scheduled = false;
    render();
  });
}

function render(): void {
  if (!host || over) return;
  const blocked = waiting.filter(isBlocking);
  document.title = `${blocked.length ? `(${blocked.length}) ` : ''}${open ? titleOf(open.thread) : 'DeepCode'}`;
  parts.head.replaceChildren(
    ...(open ? [button('←', () => go(), 'back')] : []),
    h('h1', {}, open ? titleOf(open.thread) : 'DeepCode'),
    ...(open ? [h('p', { className: 'muted' }, open.thread.cwd)] : []),
  );
  parts.head.querySelector('.back')?.setAttribute('aria-label', t('All sessions'));
  const notices = [
    !online &&
      h('p', { className: 'warning', role: 'status' }, t('The line is down. Trying again…')),
    lost && h('p', { className: 'warning' }, t('Some output was lost while the line was down.')),
    problem && h('p', { className: 'error', role: 'alert' }, problem),
  ].filter((notice) => notice !== false && notice !== '') as HTMLElement[];
  parts.notices.replaceChildren(...notices);
  if (open) renderSession(open);
  else {
    renderList(blocked);
    place(parts.head, parts.notices, parts.list);
  }
}

/** Without touching what is there already: moving a field loses the focus. */
function place(...wanted: HTMLElement[]): void {
  const there = [...document.body.children];
  if (there.length === wanted.length && wanted.every((part, at) => there[at] === part)) return;
  document.body.replaceChildren(...wanted);
}

function renderSession({ thread, entries, turnId }: NonNullable<typeof open>): void {
  const running = live.get(thread.id);
  const owner = owners[thread.id];
  const theirs = !isApprover() && !!turnId && !!owner && owner !== connection.client;
  const { scrollHeight, scrollTop, clientHeight } = document.scrollingElement!;
  const following = scrollHeight - scrollTop - clientHeight < 80;
  // The turn that runs is in the thread too, but with its question only.
  const before = running && !running.partial ? fromThreadWithout(thread, running.turnId) : entries;
  sync(parts.timeline, [...before, ...(running?.entries ?? [])], drawEntry);
  const asked = waiting.filter((item) => isBlocking(item) && item.threadId === thread.id);
  if (theirs)
    parts.waiting.replaceChildren(
      h(
        'section',
        {},
        h('p', {}, t('Another window runs this session.')),
        ...asked.map((item) => h('p', { className: 'muted' }, summaryOf(item))),
        button(
          t('Take over'),
          () => void act(() => request('thread/claim', { threadId: thread.id })),
          'primary',
        ),
      ),
    );
  else {
    if (parts.waiting.querySelector('section:not([data-id])')) parts.waiting.replaceChildren();
    // An answer that is being written must not go because another request came.
    for (const old of [...parts.waiting.children] as HTMLElement[])
      if (!asked.some(({ id }) => id === old.dataset.id)) old.remove();
    for (const item of asked)
      if (![...parts.waiting.children].some((old) => (old as HTMLElement).dataset.id === item.id))
        parts.waiting.append(drawRequest(item));
  }
  const steering = host.capabilities.steering === true;
  text.placeholder = t(
    turnId ? 'Say something to the running turn' : 'Ask DeepCode to change something',
  );
  text.disabled = theirs || (!!turnId && !steering);
  send.disabled = text.disabled || !online || sending;
  stop.hidden = !turnId;
  mode.hidden = !!turnId;
  text.hidden = send.hidden = isApprover();
  if (isApprover()) mode.hidden = true;
  const writes = !isApprover() || turnId ? [parts.composer] : [];
  place(parts.head, parts.timeline, parts.notices, parts.waiting, ...writes);
  if (following) document.scrollingElement!.scrollTop = document.scrollingElement!.scrollHeight;
}

let settled: { thread: ThreadSnapshot; turnId: string; entries: Entry[] } | undefined;
function fromThreadWithout(thread: ThreadSnapshot, turnId: string): Entry[] {
  if (settled?.thread !== thread || settled.turnId !== turnId) {
    const turns = thread.turns.filter(({ id }) => id !== turnId);
    settled = { thread, turnId, entries: fromThread({ ...thread, turns }) };
  }
  return settled.entries;
}

let listed = '';
function renderList(blocked: AttentionItem[]): void {
  // Drawing it again would close a menu that is open.
  const now = JSON.stringify([sessions, waiting]);
  if (now === listed) return;
  listed = now;
  const folders = [...new Set([host.host!.cwd, ...sessions.map(({ cwd }) => cwd)])];
  const old = parts.list.querySelector('select');
  const folder = h(
    'select',
    { label: t('Folder') },
    ...folders.map((cwd) => h('option', { value: cwd, selected: cwd === old?.value }, cwd)),
  );
  const start = async (): Promise<void> => {
    const cwd = parts.list.querySelector('select')!.value;
    const { id } = await request('thread/start', { cwd });
    go(id);
  };
  const row = (threadId: string, title: string, detail: string, badge?: string): HTMLElement =>
    h(
      'li',
      {},
      h(
        'a',
        {
          href: `#session=${encodeURIComponent(threadId)}`,
          onclick: (event) => {
            event.preventDefault();
            go(threadId);
          },
        },
        h('strong', {}, title),
        badge && h('span', { className: 'badge' }, badge),
        h('span', { className: 'muted' }, detail),
      ),
    );
  const status = new Map(waiting.map((item) => [item.threadId, item.kind]));
  const badges = { running: 'Runs now', failed: 'Failed', finished: 'Finished' } as const;
  const list = (rows: HTMLElement[], none: Word): HTMLElement =>
    rows.length ? h('ul', {}, ...rows) : h('p', { className: 'muted' }, t(none));
  const when = (time: string): string => new Date(time).toLocaleString(language);
  const all = sessions.map(({ id, title, cwd, updatedAt }) => {
    const kind = status.get(id);
    const badge = kind && kind in badges ? t(badges[kind as keyof typeof badges]) : undefined;
    return row(id, title ?? t('Untitled session'), `${cwd} · ${when(updatedAt)}`, badge);
  });
  const others = waiting.flatMap((item) =>
    item.kind in badges
      ? row(
          item.threadId,
          item.title ?? t('Untitled session'),
          `${item.cwd} · ${when(item.since)}`,
          t(badges[item.kind as keyof typeof badges]),
        )
      : [],
  );
  parts.list.replaceChildren(
    ...(blocked.length
      ? [
          h('h2', {}, t('Needs you')),
          h(
            'ul',
            { className: 'needs-you' },
            ...blocked.map((item) =>
              row(item.threadId, item.title ?? t('Untitled session'), summaryOf(item)),
            ),
          ),
        ]
      : []),
    ...(isApprover()
      ? blocked.length && !others.length
        ? []
        : [h('h2', {}, t('Sessions')), list(others, 'Nothing runs, and nothing waits for you.')]
      : [
          h('h2', {}, t('New session')),
          h(
            'div',
            { className: 'actions' },
            folder,
            button(t('Start'), () => void act(start), 'primary'),
          ),
          h('h2', {}, t('Sessions')),
          list(all, 'No sessions yet.'),
        ]),
  );
}

function titleOf(thread: ThreadSnapshot): string {
  const listed = sessions.find(({ id }) => id === thread.id);
  // The list is older than the first message of a new session.
  const running = waiting.find(({ threadId }) => threadId === thread.id);
  return thread.title ?? listed?.title ?? running?.title ?? t('Untitled session');
}

function summaryOf(item: AttentionItem): string {
  if (item.kind === 'approval') return `${item.toolName} · ${item.reason}`;
  return item.kind === 'question' ? item.question : '';
}

function drawEntry(entry: Entry): HTMLElement {
  switch (entry.kind) {
    case 'user': {
      const { from } = entry;
      const origin =
        from &&
        h(
          'div',
          { className: 'from' },
          t('Written by the agent of another session:'),
          ' ',
          button(from.title, () => go(from.threadId), 'link'),
        );
      return h('div', { className: 'entry user' }, origin, entry.text);
    }
    case 'assistant':
      return h('div', { className: 'entry assistant' }, entry.text);
    case 'error':
      return h('div', { className: 'entry error' }, entry.text);
    case 'thinking':
      return h(
        'details',
        { className: 'entry muted' },
        h('summary', {}, t('Thinking')),
        h('pre', {}, entry.text),
      );
    case 'note':
      return h(
        'div',
        { className: 'entry muted' },
        t(
          entry.note === 'summary'
            ? 'The model now gets a summary of what came before.'
            : 'Old tool output no longer goes to the model.',
        ),
      );
    case 'tool': {
      const { name, input, result } = entry;
      const className = `entry tool${result?.isError ? ' failed' : ''}`;
      const details = h(
        'details',
        {},
        h(
          'summary',
          {},
          h('strong', {}, name),
          ' ',
          h('code', {}, target(input)),
          !result && h('span', { className: 'badge' }, ' …'),
        ),
        h('pre', {}, JSON.stringify(input, null, 2)),
        h('p', { className: 'muted' }, t(result ? 'Result' : 'Still running')),
        result && h('pre', {}, result.content),
      );
      return h('div', { className }, result?.card && drawCard(result.card), details);
    }
    case 'other':
      return h(
        'details',
        { className: 'entry muted' },
        h('summary', {}, entry.label),
        h('pre', {}, JSON.stringify(entry.value, null, 2)),
      );
  }
}

const MARKS = { ok: ['✓', 'Good'], warn: ['!', 'Not quite good'], bad: ['✕', 'Bad'] } as const;

/** Above the call that it came from, so that nobody takes it for a part of the page. */
function drawCard({ title, status, rows }: ResultCard): HTMLElement {
  const mark = (of?: ResultCard['status']): HTMLElement | undefined => {
    if (!of) return undefined;
    const [sign, word] = MARKS[of];
    return h('span', { className: `mark ${of}`, role: 'img', label: t(word) }, sign);
  };
  return h(
    'table',
    { className: 'card' },
    h('caption', {}, mark(status), ' ', title),
    h(
      'tbody',
      {},
      ...rows.map((row) =>
        h(
          'tr',
          {},
          h('th', { scope: 'row' }, row.label),
          h('td', {}, row.value, ' ', mark(row.status)),
        ),
      ),
    ),
  );
}

const MODES: Partial<Record<string, Word>> = {
  default: 'Ask before changes',
  acceptEdits: 'Accept edits',
  plan: 'Plan only',
  auto: 'Decide automatically',
  dontAsk: 'Never ask',
  bypassPermissions: 'Skip approvals',
};

function drawRequest(item: AttentionItem): HTMLElement {
  const { threadId, turnId } = item;
  const section = h('section');
  section.dataset.id = item.id;
  if (item.kind === 'approval') {
    const { toolName, reason, rule, mode, requestId } = item;
    const elsewhere = isApprover() && toolName === PAYMENT;
    const decide = (decision: ApprovalDecision) => () =>
      void act(() => request('approval/respond', { threadId, turnId, requestId, decision, rule }));
    const text = h(
      'div',
      {},
      h('h2', {}, t('DeepCode wants to use {tool}', { tool: toolName })),
      h('pre', {}, reason),
      mode && h('p', { className: 'muted' }, t('Mode'), ': ', MODES[mode] ? t(MODES[mode]) : mode),
      elsewhere && h('p', {}, t('A payment can only be allowed on the computer itself.')),
      h(
        'div',
        { className: 'actions' },
        button(t('Deny'), decide('deny')),
        rule && button(t('Always allow {rule}', { rule }), decide('always')),
        !elsewhere && button(t('Allow once'), decide('allow'), 'primary'),
      ),
    );
    section.append(text);
  } else if (item.kind === 'question') {
    const { requestId } = item;
    const own = h('input', { type: 'text', label: t('Your own answer') });
    own.placeholder = t('Your own answer');
    const boxes = item.options.map(({ label, description }) => {
      const box = h('input', { type: item.multiSelect ? 'checkbox' : 'radio', name: item.id });
      box.value = label;
      return h('label', {}, box, h('strong', {}, label), ' ', description);
    });
    const form: HTMLFormElement = h(
      'form',
      {
        onsubmit: (event: SubmitEvent) => {
          event.preventDefault();
          const chosen = [...form.querySelectorAll<HTMLInputElement>(':checked')];
          const said = [...chosen.map(({ value }) => value), own.value.trim()].filter(Boolean);
          if (!said.length) return;
          const answer = said.join(', ');
          void act(() => request('user-input/respond', { threadId, turnId, requestId, answer }));
        },
      },
      h('h2', {}, item.question),
      ...boxes,
      h(
        'div',
        { className: 'actions' },
        own,
        h('button', { type: 'submit', className: 'primary' }, t('Answer')),
      ),
    );
    section.append(form);
  }
  return section;
}

// ── Start ────────────────────────────────────────────────────────────────

/** Resolves once the code that brought this device here has let it in. */
function pair(code: string): Promise<void> {
  return new Promise((resolve) => {
    const [, kind = ''] = /(iPhone|iPad|Android|Mac|Windows|Linux)/.exec(navigator.userAgent) ?? [];
    const name = h('input', { type: 'text', value: kind, label: t('Name'), maxLength: 40 });
    const wrong = h('p', { className: 'error', role: 'alert' });
    const go = h('button', { type: 'submit', className: 'primary' }, t('Pair this device'));
    const form = h(
      'form',
      {
        className: 'pair',
        onsubmit: async (event: SubmitEvent) => {
          event.preventDefault();
          go.disabled = true;
          const response = await fetch('api/devices', {
            method: 'POST',
            headers: { authorization: `Bearer ${code}`, 'content-type': 'application/json' },
            body: JSON.stringify({ name: name.value }),
          }).catch(() => undefined);
          if (response?.ok) {
            localStorage.setItem(DEVICE, ((await response.json()) as { secret: string }).secret);
            return resolve();
          }
          go.disabled = response?.status === 401;
          wrong.textContent = t(
            go.disabled
              ? 'This link is not good any more. Get a new one: deepcode web pair'
              : 'DeepCode did not answer. Try again.',
          );
        },
      },
      h(
        'p',
        {},
        t('This device can then answer what your sessions ask, and stop them. Nothing else.'),
      ),
      h('p', { className: 'muted' }, t('To take that back: deepcode web forget')),
      h('label', {}, t('Name'), ' ', name),
      wrong,
      h('div', { className: 'actions' }, go),
    );
    document.body.replaceChildren(h('header', {}, h('h1', {}, 'DeepCode')), form);
  });
}

/** Says why there is nothing to see. */
function shutOut(error: unknown): void {
  over = true;
  const away = location.protocol === 'https:';
  const paired = localStorage.getItem(DEVICE) !== null;
  const message = error instanceof Error ? error.message : String(error);
  document.body.replaceChildren(
    h('header', {}, h('h1', {}, 'DeepCode')),
    h(
      'p',
      { className: 'notices error', role: 'alert' },
      away && error instanceof UnauthorizedError
        ? t(paired ? 'This device is not paired any more.' : 'This device is not paired.')
        : message,
    ),
    h(
      'p',
      { className: 'notices' },
      t(
        away
          ? 'Open the link that `deepcode web pair` prints.'
          : 'Open the address that `deepcode web` printed.',
      ),
    ),
  );
}

client.subscribe(receive);
client.subscribeDisconnect(shutOut);
if (hash.has('pair')) await pair(hash.get('pair')!);
try {
  host = await client.connect();
  owners = { ...host.host!.owners, ...owners };
  addEventListener('popstate', () => void show(addressed()));
  await readList();
  await show(addressed());
} catch (error) {
  shutOut(error);
}
