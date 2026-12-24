import type { JSX } from 'react';

/** Branch glyph, shared by everything that names a workspace's branch. */
export function IconBranch({ size = 12 }: { size?: number }): JSX.Element {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="4.5" cy="3.6" r="1.6" />
      <circle cx="4.5" cy="12.4" r="1.6" />
      <circle cx="11.5" cy="5" r="1.6" />
      <path d="M4.5 5.2v5.6" />
      <path d="M11.5 6.6c0 2.6-4.6 1.8-6.6 4.2" />
    </svg>
  );
}
