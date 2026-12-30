import type { ReactNode } from 'react';
import type { RepKind } from '@/domain/types';

const GLYPHS: Record<RepKind, ReactNode> = {
  cartoon: (
    <>
      <path
        d="M2.4 11.8C4.3 5.2 6.8 12.8 9.4 7.2c1.4-2.9 3-3.1 4.8-.6"
        stroke="currentColor"
        strokeWidth="1.5"
        fill="none"
        strokeLinecap="round"
      />
      <path
        d="M12.1 4.1l2.4 2.4-3.1 1"
        stroke="currentColor"
        strokeWidth="1.3"
        fill="none"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </>
  ),
  sticks: (
    <>
      <path
        d="M4.4 12 8 7.4l3.4 3.6L14.8 6.4"
        stroke="currentColor"
        strokeWidth="1.4"
        fill="none"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <circle cx="4.4" cy="12" r="1.45" fill="currentColor" />
      <circle cx="8" cy="7.4" r="1.25" fill="currentColor" opacity=".78" />
      <circle cx="11.4" cy="11" r="1.25" fill="currentColor" opacity=".78" />
      <circle cx="14.8" cy="6.4" r="1.45" fill="currentColor" />
    </>
  ),
  spheres: (
    <>
      <circle cx="6.4" cy="10" r="3.3" stroke="currentColor" strokeWidth="1.3" fill="currentColor" fillOpacity=".16" />
      <circle cx="11.4" cy="6.8" r="2.3" stroke="currentColor" strokeWidth="1.3" fill="currentColor" fillOpacity=".08" />
      <circle cx="12.4" cy="11.6" r="1.8" stroke="currentColor" strokeWidth="1.3" fill="currentColor" fillOpacity=".22" />
    </>
  ),
  surface: (
    <>
      <path
        d="M2.8 9.4c0-2 1.7-3.6 3.8-3.6 1.1 0 2 .4 2.8 1.1.8-.8 1.9-1.3 3.1-1.3 2.3 0 4 1.6 4 3.6 0 2.1-1.6 3.2-3.6 3.8-1.4.4-2.7 1.4-4.2 1.4-2.8 0-5.9-1.9-5.9-5Z"
        stroke="currentColor"
        strokeWidth="1.3"
        fill="currentColor"
        fillOpacity=".16"
        strokeLinejoin="round"
      />
    </>
  ),
  lines: (
    <>
      <path
        d="M2.6 8.4 6.2 11.8l3.2-4.6 3.4 4.2 2.8-4.6"
        stroke="currentColor"
        strokeWidth="1.3"
        fill="none"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <circle cx="2.6" cy="8.4" r="1.05" fill="currentColor" />
      <circle cx="6.2" cy="11.8" r=".95" fill="currentColor" opacity=".7" />
      <circle cx="9.4" cy="7.2" r=".95" fill="currentColor" opacity=".7" />
      <circle cx="12.8" cy="11.4" r=".95" fill="currentColor" opacity=".7" />
      <circle cx="15.6" cy="6.8" r="1.05" fill="currentColor" />
    </>
  ),
  ribbon: (
    <>
      <path
        d="M2.6 12.8c1.8-6.4 3.8-6.4 5.8 0s4 6.4 5.8 0l1.4-2.2c-1.8 6.4-3.8 6.4-5.8 0s-4-6.4-5.8 0L2.6 12.8Z"
        fill="currentColor"
        fillOpacity=".18"
      />
      <path
        d="M2.6 12.8c1.8-6.4 3.8-6.4 5.8 0s4 6.4 5.8 0l1.4-2.2M9.8 12.8c1.8-6.4 3.8-6.4 5.8 0"
        stroke="currentColor"
        strokeWidth="1.2"
        fill="none"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </>
  ),
  labels: (
    <>
      <path d="M4.4 4.8h9.2M9 4.8v8.2" stroke="currentColor" strokeWidth="1.6" fill="none" strokeLinecap="round" />
      <path d="M4.4 14.8h9.2" stroke="currentColor" strokeWidth="1.2" fill="none" strokeLinecap="round" opacity=".55" />
    </>
  ),
  dots: (
    <>
      <circle cx="4.2" cy="5" r="1.1" fill="currentColor" />
      <circle cx="9" cy="4.2" r="1.1" fill="currentColor" opacity=".8" />
      <circle cx="13.8" cy="5.4" r="1.1" fill="currentColor" opacity=".65" />
      <circle cx="3.4" cy="9.8" r="1.1" fill="currentColor" opacity=".65" />
      <circle cx="8.4" cy="9.2" r="1.1" fill="currentColor" />
      <circle cx="13.2" cy="10.2" r="1.1" fill="currentColor" opacity=".8" />
      <circle cx="5.4" cy="14" r="1.1" fill="currentColor" opacity=".8" />
      <circle cx="10.4" cy="13.6" r="1.1" fill="currentColor" opacity=".65" />
      <circle cx="14.8" cy="13.8" r="1.1" fill="currentColor" />
    </>
  ),
  mesh: (
    <>
      <path
        d="M3 5.6 9 3l6 2.6v6.8L9 15l-6-2.6Z"
        stroke="currentColor"
        strokeWidth="1.2"
        fill="none"
        strokeLinejoin="round"
      />
      <path
        d="M3 5.6 9 8.3l6-2.7M9 8.3V15M6 4.3l6 2.7-6 2.7M12 4.3 6 7l6 2.7"
        stroke="currentColor"
        strokeWidth="1"
        fill="none"
        strokeLinejoin="round"
        opacity=".65"
      />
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
