// The language of the interface. The English text is its own key, so the code
// says what the screen says, and the compiler finds a text without a
// translation. What the server, a model or a file says is shown as it is.

import { Fragment, createElement, useSyncExternalStore, type ReactNode } from 'react';
import type { LanguageChoice } from './preferences.js';
import { zh } from './zh.js';

export type Language = 'en' | 'zh';
/** A text of the interface, in English. */
export type Phrase = keyof typeof zh;

let language: Language = 'en';
const listeners = new Set<() => void>();

export function currentLanguage(): Language {
  return language;
}

export function applyLanguage(choice: LanguageChoice): void {
  const next =
    choice === 'system'
      ? navigator.language.toLowerCase().startsWith('zh')
        ? 'zh'
        : 'en'
      : choice;
  document.documentElement.lang = next === 'zh' ? 'zh-CN' : 'en';
  if (next === language) return;
  language = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Draws the component again when the language changes. */
export function useLanguage(): Language {
  return useSyncExternalStore(subscribe, currentLanguage, currentLanguage);
}

const translated = (phrase: Phrase): string => (language === 'zh' ? zh[phrase] : phrase);

/** `t('{count} files', { count })`. Call it while drawing, not when a module loads. */
export function t(phrase: Phrase, values?: Record<string, string | number>): string {
  const text = translated(phrase);
  return values ? text.replace(/\{(\w+)\}/g, (all, name) => String(values[name] ?? all)) : text;
}

/** A reason from the server, which speaks English. One without a translation stays as it is. */
export function tKnown(reason: string): string {
  if (reason in zh) return t(reason as Phrase);
  // "it isn't known what became of it: it was still being written"
  const at = reason.indexOf(': ');
  const outer = reason.slice(0, at);
  return at > 0 && outer in zh ? `${t(outer as Phrase)}: ${tKnown(reason.slice(at + 2))}` : reason;
}

/** Like `t`, for a text with elements in it: `rich('Open {file} first', { file: <code>…</code> })`. */
export function rich(phrase: Phrase, values: Record<string, ReactNode>): ReactNode {
  return translated(phrase)
    .split(/\{(\w+)\}/)
    .map((part, at) =>
      createElement(Fragment, { key: at }, at % 2 === 1 ? (values[part] ?? `{${part}}`) : part),
    );
}
