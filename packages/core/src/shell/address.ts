// Where a program says it can be reached, as a development server does when it
// is up. It is only what was written: nobody checks that it is true.

/** Colors, which some put in the middle of the address. */
const COLOR = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');
const HOST = String.raw`localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]|[a-z0-9-]{1,63}\.localhost`;
const ADDRESS = new RegExp(
  String.raw`\bhttps?:\/\/(?:${HOST})(?::\d{1,5})?(?![\w.:@-])(?:\/[^\s"'\`<>()\x00-\x1f]{0,500})?`,
  'i',
);

/** The first address on this computer in `text`, the way a browser can open it. */
export function localAddress(text: string): string | undefined {
  const [found] = ADDRESS.exec(text.replace(COLOR, '')) ?? [];
  if (found === undefined || !URL.canParse(found)) return undefined;
  // The end of a sentence is not a part of it.
  const url = new URL(found.replace(/[.,;:!?]+$/, ''));
  // "Every address of this computer" is none that a browser can go to.
  if (url.hostname === '0.0.0.0' || url.hostname === '[::]') url.hostname = 'localhost';
  return url.href;
}
