/**
 * Pure layout for SVG overlay labels (engine layer, no DOM access).
 *
 * Overlay labels are rendered as absolutely positioned SVG <text> elements
 * on top of the Mol* canvas. When several overlays are active (atom labels,
 * measurements, pocket residues, interaction categories) their anchors can
 * collapse onto the same screen pixels. This module decides deterministically
 * which labels to draw: higher-priority labels are placed first and any later
 * label whose estimated bounding box overlaps an already placed label or
 * leaves the viewport is skipped. Markers and lines are unaffected.
 */

export interface OverlayLabelCandidate {
  text: string;
  /** SVG x attribute (left edge of the text run, CSS pixels). */
  x: number;
  /** SVG y attribute (text baseline, CSS pixels). */
  baseline: number;
  /** Lower numbers are placed first. */
  priority: number;
}

export interface OverlayLabelViewport {
  width: number;
  height: number;
}

export interface OverlayLabelBox {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface OverlayLabelLayout<T extends OverlayLabelCandidate> {
  /** Candidates to render, in their original input order. */
  accepted: T[];
  /** Candidates suppressed because they were out of bounds or collided. */
  rejected: T[];
}

/** Priority order agreed for the 3D viewport overlays. */
export const OVERLAY_LABEL_PRIORITY = {
  atom: 0,
  measurement: 1,
  pocketMarker: 2,
  interaction: 3,
} as const;

export type OverlayLabelPriority =
  (typeof OVERLAY_LABEL_PRIORITY)[keyof typeof OVERLAY_LABEL_PRIORITY];

/** Minimum empty space kept between two accepted labels, in CSS pixels. */
export const OVERLAY_LABEL_GAP = 3;

/**
 * Conservative box metrics for the 11px monospace overlay labels. The box is
 * intentionally a little larger than real glyph bounds so two labels that
 * pass the collision test cannot touch on screen.
 */
const LABEL_CHAR_WIDTH = 7;
const LABEL_WIDTH_PADDING = 2;
const LABEL_ASCENT = 10;
const LABEL_DESCENT = 4;

export function estimateOverlayLabelBox(
  candidate: Pick<OverlayLabelCandidate, 'text' | 'x' | 'baseline'>,
): OverlayLabelBox {
  return {
    left: candidate.x,
    top: candidate.baseline - LABEL_ASCENT,
    right: candidate.x + candidate.text.length * LABEL_CHAR_WIDTH + LABEL_WIDTH_PADDING,
    bottom: candidate.baseline + LABEL_DESCENT,
  };
}

export function isBoxInsideViewport(
  box: OverlayLabelBox,
  viewport: OverlayLabelViewport,
): boolean {
  return (
    Number.isFinite(box.left) &&
    Number.isFinite(box.top) &&
    Number.isFinite(box.right) &&
    Number.isFinite(box.bottom) &&
    box.left >= 0 &&
    box.top >= 0 &&
    box.right <= viewport.width &&
    box.bottom <= viewport.height
  );
}

/** True when the boxes are closer than `gap` on both axes (or overlap). */
export function boxesOverlap(
  a: OverlayLabelBox,
  b: OverlayLabelBox,
  gap: number = OVERLAY_LABEL_GAP,
): boolean {
  return (
    a.left < b.right + gap &&
    a.right + gap > b.left &&
    a.top < b.bottom + gap &&
    a.bottom + gap > b.top
  );
}

/**
 * Greedy priority placement with a deterministic tie-break on input order.
 * Markers/circles/lines are drawn separately; only the text boxes are laid
 * out here. The `accepted` array preserves input order so the SVG output does
 * not reorder text nodes as priorities change.
 */
export function layoutOverlayLabels<T extends OverlayLabelCandidate>(
  candidates: readonly T[],
  viewport: OverlayLabelViewport,
  gap: number = OVERLAY_LABEL_GAP,
): OverlayLabelLayout<T> {
  const ordered = candidates
    .map((candidate, index) => ({
      candidate,
      index,
      box: estimateOverlayLabelBox(candidate),
    }))
    .sort((a, b) => a.candidate.priority - b.candidate.priority || a.index - b.index);

  const accepted: typeof ordered = [];
  const rejected: typeof ordered = [];

  for (const item of ordered) {
    const valid = item.candidate.text.length > 0 && isBoxInsideViewport(item.box, viewport);
    if (!valid || accepted.some((placed) => boxesOverlap(placed.box, item.box, gap))) {
      rejected.push(item);
      continue;
    }
    accepted.push(item);
  }

  accepted.sort((a, b) => a.index - b.index);
  rejected.sort((a, b) => a.index - b.index);
  return {
    accepted: accepted.map((item) => item.candidate),
    rejected: rejected.map((item) => item.candidate),
  };
}
