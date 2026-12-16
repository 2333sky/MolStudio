import type { ReactNode } from 'react';
import type { RepKind } from '@/domain/types';

const GLYPHS: Record<RepKind, ReactNode> = {
  cartoon: (
    <>
      <path d="M2.2 10.6C4 3.6 6 12.6 8 7.2s3.8-3.4 5.8 1.2" stroke="currentColor" strokeWidth="1.6" fill="none" strokeLinecap="round" />
      <path d="M10.5 7.6c1.3-1.3 2.4-1.4 3.5-.4" stroke="currentColor" strokeWidth="1.2" fill="none" strokeLinecap="round" opacity=".55" />
    </>
  ),
  sticks: (
    <>
      <path d="M4.5 11.5 8 7.2l3.4 3.6 3.2-4.6" stroke="currentColor" strokeWidth="1.5" fill="none" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="4.5" cy="11.5" r="1.5" fill="currentColor" />
      <circle cx="8" cy="7.2" r="1.3" fill="currentColor" opacity=".7" />
      <circle cx="11.4" cy="10.8" r="1.3" fill="currentColor" opacity=".7" />
      <circle cx="14.6" cy="6.2" r="1.5" fill="currentColor" />
    </>
  ),
  spheres: (
    <>
      <circle cx="6.2" cy="9.8" r="3.2" stroke="currentColor" strokeWidth="1.2" fill="currentColor" fillOpacity=".18" />
      <circle cx="11.2" cy="6.8" r="2.3" stroke="currentColor" strokeWidth="1.2" fill="currentColor" fillOpacity=".1" />
      <circle cx="12.6" cy="11.2" r="1.7" stroke="currentColor" strokeWidth="1.2" fill="currentColor" fillOpacity=".22" />
    </>
  ),
  surface: (
    <>
      <path
        d="M2.8 9.4c0-2 1.7-3.6 3.8-3.6 1.1 0 2 .4 2.8 1.1.8-.8 1.9-1.3 3.1-1.3 2.3 0 4 1.6 4 3.6 0 2.1-1.6 3.2-3.6 3.8-1.4.4-2.7 1.4-4.2 1.4-2.8 0-5.9-1.9-5.9-5Z"
        stroke="currentColor"
        strokeWidth="1.2"
        fill="currentColor"
        fillOpacity=".2"
      />
    </>
  ),
  lines: (
    <>
      <path d="M2.6 8.2 6 11.4l3.2-4.2 3.4 4 2.8-4.4" stroke="currentColor" strokeWidth="1.2" fill="none" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="2.6" cy="8.2" r="1" fill="currentColor" />
      <circle cx="12.6" cy="11.2" r="1" fill="currentColor" />
      <circle cx="15.4" cy="6.8" r="1" fill="currentColor" />
    </>
  ),
};

export function RepGlyph({ kind, size = 16 }: { kind: RepKind; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 18 18" fill="none" aria-hidden="true" className="ms-rep-glyph">
      {GLYPHS[kind] ?? GLYPHS.lines}
    </svg>
  );
}
