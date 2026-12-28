import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

interface View {
  id: string;
  type?: string;
}

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const { contributes } = JSON.parse(read('../package.json')) as {
  contributes: { views: Record<string, View[]> };
};

// Without the type VS Code takes a view for a tree. It then never asks for the
// webview, and shows "There is no data provider registered" in its place.
it('declares every webview as one', () => {
  const registered = [
    ...read('./extension.ts').matchAll(/registerWebviewViewProvider\(\s*'([^']+)'/g),
  ];
  const views = Object.values(contributes.views).flat();
  const webviews = views.filter(({ type }) => type === 'webview').map(({ id }) => id);
  expect(registered.map(([, id]) => id)).toEqual(['deepcode.chat']);
  expect(webviews).toEqual(['deepcode.chat']);
});
