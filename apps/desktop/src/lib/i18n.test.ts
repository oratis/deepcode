// @vitest-environment node
// The compiler already refuses a text without a translation. Here: that the
// translations fit, and that no text on a screen goes around them.
import { readdirSync, readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyLanguage, currentLanguage, rich, t, tKnown } from './i18n.js';
import { zh } from './zh.js';

const names = (text: string): string[] =>
  [...text.matchAll(/\{(\w+)\}/g)].map(([, name]) => name!).sort();

describe('the dictionary', () => {
  it.each(Object.entries(zh))('fits: %s', (english, chinese) => {
    expect(chinese.trim()).not.toBe('');
    expect(names(chinese)).toEqual(names(english));
  });
});

describe('t', () => {
  const root = { lang: '' };
  beforeEach(() => {
    vi.stubGlobal('document', { documentElement: root });
    vi.stubGlobal('navigator', { language: 'en-US' });
  });
  afterEach(() => {
    applyLanguage('en');
    vi.unstubAllGlobals();
  });

  it('speaks the language that was chosen', () => {
    applyLanguage('zh');
    expect([t('Settings'), root.lang]).toEqual(['设置', 'zh-CN']);
    applyLanguage('en');
    expect([t('Settings'), root.lang]).toEqual(['Settings', 'en']);
  });

  it.each([
    ['zh-CN', 'zh'],
    ['zh-Hant-TW', 'zh'],
    ['en-CN', 'en'],
    ['fr-FR', 'en'],
  ])('follows a system in %s with %s', (system, expected) => {
    vi.stubGlobal('navigator', { language: system });
    applyLanguage('system');
    expect(currentLanguage()).toBe(expected);
  });

  it('translates what the server says, as far as it is known', () => {
    const nested = "it isn't known what became of it: it was still being written";
    expect(tKnown(nested)).toBe(nested);
    applyLanguage('zh');
    expect(tKnown('it has changed since')).toBe('之后又被改过');
    expect(tKnown(nested)).toBe('不清楚它后来变成了什么: 当时还在写入');
    expect(tKnown("it isn't known what became of it: EIO: i/o error")).toBe(
      '不清楚它后来变成了什么: EIO: i/o error',
    );
    expect(tKnown('EACCES: permission denied')).toBe('EACCES: permission denied');
  });

  it('fills in values as they are, and elements too', () => {
    expect(t('Open {path}', { path: '$& {name}' })).toBe('Open $& {name}');
    const file = createElement('code', null, 'a.json');
    applyLanguage('zh');
    const text = rich('Add the snippet below to {file}. It counts from your next message.', {
      file,
    });
    expect(renderToStaticMarkup(text)).toBe(
      '把下面的片段加到 <code>a.json</code>，从你的下一条消息起生效。',
    );
  });
});

/** The same in every language. */
const NAMES = /DEEPCODE|DeepCode|\bDC\b|platform\.deepseek\.com|deepcode plugins install/g;
const SHOWN = new Set(['title', 'aria-label', 'placeholder', 'alt', 'label', 'subtitle']);

function untranslated(path: string): string[] {
  const text = readFileSync(path, 'utf8');
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found: string[] = [];
  const check = (node: ts.Node, words: string): void => {
    if (!/[A-Za-z]{2}/.test(words.replace(NAMES, '').replace(/&\w+;/g, ''))) return;
    const { line } = file.getLineAndCharacterOfPosition(node.getStart());
    found.push(`${path.split('/').pop()}:${line + 1} ${words.trim()}`);
  };
  const visit = (node: ts.Node): void => {
    // What is in <code> is code.
    if (ts.isJsxElement(node) && node.openingElement.tagName.getText() === 'code') return;
    if (ts.isJsxText(node)) check(node, node.text);
    if (ts.isJsxAttribute(node) && SHOWN.has(node.name.getText()))
      if (node.initializer && ts.isStringLiteral(node.initializer))
        check(node, node.initializer.text);
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

it('leaves no text on a screen out of the dictionary', () => {
  const src = new URL('../', import.meta.url).pathname;
  const files = ['', 'components/', 'screens/'].flatMap((folder) =>
    readdirSync(src + folder)
      .filter((name) => name.endsWith('.tsx') && !/\.test\.|^preview/.test(name))
      .map((name) => src + folder + name),
  );
  expect(files.length).toBeGreaterThan(30);
  // Examples of what to type.
  const examples = [/^Onboarding\.tsx:\d+ (sk-\.\.\.|https:)/, /^Plugins\.tsx:\d+ gh:/];
  expect(
    files.flatMap(untranslated).filter((text) => !examples.some((example) => example.test(text))),
  ).toEqual([]);
});
