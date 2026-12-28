// Light or dark. `<html data-theme>` picks the colors in index.css, and the
// native window follows with its title bar, menus and dialogs.

import type { Theme } from './preferences.js';
import { setWindowTheme } from './tauri-api.js';

const DARK = '(prefers-color-scheme: dark)';
let chosen: Theme = 'dark';
let watching = false;

function paint(): void {
  const shown = chosen === 'system' ? (matchMedia(DARK).matches ? 'dark' : 'light') : chosen;
  document.documentElement.dataset.theme = shown;
  setWindowTheme(chosen, shown).catch((error) => console.warn('[theme]', String(error)));
}

export function applyTheme(theme: Theme): void {
  chosen = theme;
  if (!watching) {
    watching = true;
    // This also changes when the window stops insisting on a theme of its own.
    matchMedia(DARK).addEventListener('change', () => chosen === 'system' && paint());
  }
  paint();
}
