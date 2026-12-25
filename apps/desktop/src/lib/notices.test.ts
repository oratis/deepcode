import { describe, expect, it } from 'vitest';
import type { AgentEvt } from './conversation.js';
import { noticeFor } from './notices.js';
import { loadPreferences, savePreferences, type Preferences } from './preferences.js';

const on: Preferences = { notifyFinished: true, notifyNeedsMe: true, updates: 'auto' };
const away = { watching: false, continues: false };
const turn = { threadId: 'A', turnId: 't' };
const ended = (stopReason: string): AgentEvt => ({ ...turn, kind: 'turn_done', stopReason });
const asks = (type: string): AgentEvt => ({ ...turn, kind: 'event', type });

describe('noticeFor', () => {
  it('names what happened, and says nothing about a stopped turn or plain output', () => {
    expect(noticeFor(ended('end_turn'), on, away)).toBe('finished');
    expect(noticeFor(ended('error'), on, away)).toBe('failed');
    expect(noticeFor(asks('permission_request'), on, away)).toBe('approval');
    expect(noticeFor(asks('ask_user'), on, away)).toBe('question');
    expect(noticeFor(ended('aborted'), on, away)).toBeNull();
    expect(noticeFor(asks('text_delta'), on, away)).toBeNull();
  });

  it('leaves a conversation alone that is being looked at', () => {
    for (const event of [ended('end_turn'), ended('error'), asks('permission_request')])
      expect(noticeFor(event, on, { ...away, watching: true })).toBeNull();
  });

  it('waits for the last of the queued messages, but not with a request', () => {
    const continues = { ...away, continues: true };
    expect(noticeFor(ended('end_turn'), on, continues)).toBeNull();
    expect(noticeFor(asks('permission_request'), on, continues)).toBe('approval');
  });

  it('has a switch for each of the two', () => {
    const quietEnd = { ...on, notifyFinished: false };
    expect(noticeFor(ended('error'), quietEnd, away)).toBeNull();
    expect(noticeFor(asks('ask_user'), quietEnd, away)).toBe('question');
    const quietAsk = { ...on, notifyNeedsMe: false };
    expect(noticeFor(asks('ask_user'), quietAsk, away)).toBeNull();
    expect(noticeFor(ended('end_turn'), quietAsk, away)).toBe('finished');
  });
});

describe('preferences', () => {
  const storage = (initial?: string) => {
    let value = initial ?? null;
    return { getItem: () => value, setItem: (_: string, next: string) => void (value = next) };
  };

  it('keeps what was chosen and leaves the rest', () => {
    const store = storage();
    expect(loadPreferences(store)).toEqual(on);
    savePreferences({ updates: 'off' }, store);
    savePreferences({ notifyFinished: false }, store);
    expect(loadPreferences(store)).toEqual({ ...on, updates: 'off', notifyFinished: false });
  });

  it('falls back to the defaults for what it cannot read', () => {
    for (const damaged of ['{', 'null', '[]', '{"updates":"always","notifyFinished":"no"}'])
      expect(loadPreferences(storage(damaged))).toEqual(on);
  });
});
