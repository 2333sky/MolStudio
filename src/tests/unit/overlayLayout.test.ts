import { describe, expect, it } from 'vitest';
import {
  boxesOverlap,
  estimateOverlayLabelBox,
  isBoxInsideViewport,
  layoutOverlayLabels,
  OVERLAY_LABEL_GAP,
  OVERLAY_LABEL_PRIORITY,
  type OverlayLabelCandidate,
} from '@/engine/overlayLayout';

const VIEWPORT = { width: 400, height: 300 };

function label(partial: Partial<OverlayLabelCandidate> & { text: string }): OverlayLabelCandidate {
  return {
    x: 100,
    baseline: 100,
    priority: OVERLAY_LABEL_PRIORITY.atom,
    ...partial,
  };
}

describe('overlay label geometry', () => {
  it('estimates a conservative monospace box around the anchor', () => {
    const box = estimateOverlayLabelBox({ text: 'AB', x: 20, baseline: 40 });
    expect(box).toEqual({ left: 20, top: 30, right: 36, bottom: 44 });
  });

  it('treats boxes closer than the gap as overlapping', () => {
    const a = { left: 0, top: 0, right: 10, bottom: 10 };
    expect(boxesOverlap(a, { left: 10, top: 0, right: 20, bottom: 10 })).toBe(true);
    expect(boxesOverlap(a, { left: 12, top: 0, right: 22, bottom: 10 })).toBe(true);
    expect(boxesOverlap(a, { left: 13, top: 0, right: 23, bottom: 10 })).toBe(false);
    expect(boxesOverlap(a, { left: 0, top: 13, right: 10, bottom: 23 })).toBe(false);
    expect(boxesOverlap(a, { left: 0, top: 12.5, right: 10, bottom: 22.5 })).toBe(true);
    expect(OVERLAY_LABEL_GAP).toBe(3);
  });

  it('keeps a box only while it stays fully inside the viewport', () => {
    expect(isBoxInsideViewport({ left: 0, top: 0, right: 400, bottom: 300 }, VIEWPORT)).toBe(true);
    expect(isBoxInsideViewport({ left: -0.1, top: 0, right: 10, bottom: 10 }, VIEWPORT)).toBe(false);
    expect(isBoxInsideViewport({ left: 0, top: -0.1, right: 10, bottom: 10 }, VIEWPORT)).toBe(false);
    expect(isBoxInsideViewport({ left: 0, top: 0, right: 400.1, bottom: 10 }, VIEWPORT)).toBe(false);
    expect(isBoxInsideViewport({ left: 0, top: 0, right: 10, bottom: 300.1 }, VIEWPORT)).toBe(false);
    expect(isBoxInsideViewport({ left: 0, top: 0, right: 10, bottom: 10 }, { width: 0, height: 0 })).toBe(false);
  });
});

describe('layoutOverlayLabels', () => {
  it('returns empty results for an empty candidate list', () => {
    expect(layoutOverlayLabels([], VIEWPORT)).toEqual({ accepted: [], rejected: [] });
  });

  it('drops labels that hit the viewport edges', () => {
    const candidates = [
      // 'AB' width = 16, top = baseline - 10, bottom = baseline + 4
      label({ text: 'AB', x: 0, baseline: 10 }),
      label({ text: 'AB', x: 400 - 16, baseline: 300 - 4 }),
      label({ text: 'AB', x: 400 - 15, baseline: 20 }),
      label({ text: 'AB', x: 20, baseline: 297 }),
      label({ text: 'AB', x: -1, baseline: 20 }),
    ];
    const result = layoutOverlayLabels(candidates, VIEWPORT);
    expect(result.accepted).toEqual([candidates[0], candidates[1]]);
    expect(result.rejected).toEqual(candidates.slice(2));
  });

  it('rejects empty text and non-finite anchors', () => {
    const empty = label({ text: '', x: 20, baseline: 20 });
    const nan = label({ text: 'AB', x: Number.NaN, baseline: 20 });
    const infinite = label({ text: 'AB', x: 20, baseline: Number.POSITIVE_INFINITY });
    const good = label({ text: 'OK', x: 200, baseline: 200 });
    const result = layoutOverlayLabels([empty, nan, infinite, good], VIEWPORT);
    expect(result.accepted).toEqual([good]);
    expect(result.rejected).toEqual([empty, nan, infinite]);
  });

  it('keeps the higher-priority label when candidates share the same box', () => {
    expect(OVERLAY_LABEL_PRIORITY.atom).toBeLessThan(OVERLAY_LABEL_PRIORITY.measurement);
    expect(OVERLAY_LABEL_PRIORITY.measurement).toBeLessThan(OVERLAY_LABEL_PRIORITY.pocketMarker);
    expect(OVERLAY_LABEL_PRIORITY.pocketMarker).toBeLessThan(OVERLAY_LABEL_PRIORITY.interaction);

    const interaction = label({ text: 'Hydrophobic', priority: OVERLAY_LABEL_PRIORITY.interaction });
    const pocket = label({ text: 'ASP 25 B:25', priority: OVERLAY_LABEL_PRIORITY.pocketMarker });
    const measurement = label({ text: '3.20 Å', priority: OVERLAY_LABEL_PRIORITY.measurement });
    const atom = label({ text: 'MK1 C1', priority: OVERLAY_LABEL_PRIORITY.atom });

    const result = layoutOverlayLabels([interaction, pocket, measurement, atom], VIEWPORT);
    expect(result.accepted).toEqual([atom]);
    expect(result.rejected).toEqual([interaction, pocket, measurement]);
  });

  it('places each priority tier before lower tiers when boxes overlap', () => {
    // Atom box covers x 100..136; measurement box at x 140 is free and beats pocket
    // marker at 145; interaction at 150 collides with all of them.
    const atom = label({ text: 'ATOM', x: 100, baseline: 100, priority: OVERLAY_LABEL_PRIORITY.atom });
    const interaction = label({ text: 'Hydrophobic', x: 150, baseline: 100, priority: OVERLAY_LABEL_PRIORITY.interaction });
    const pocket = label({ text: 'POCKET', x: 145, baseline: 100, priority: OVERLAY_LABEL_PRIORITY.pocketMarker });
    const measurement = label({ text: '3.20 Å', x: 140, baseline: 100, priority: OVERLAY_LABEL_PRIORITY.measurement });

    const result = layoutOverlayLabels([interaction, pocket, measurement, atom], VIEWPORT);
    expect(result.accepted).toEqual([measurement, atom]);
    expect(result.rejected).toEqual([interaction, pocket]);
  });

  it('breaks priority ties by input order deterministically', () => {
    const first = label({ text: 'First', priority: OVERLAY_LABEL_PRIORITY.pocketMarker });
    const second = label({ text: 'Second', priority: OVERLAY_LABEL_PRIORITY.pocketMarker });
    const result = layoutOverlayLabels([first, second], VIEWPORT);
    expect(result.accepted).toEqual([first]);
    expect(result.rejected).toEqual([second]);
  });

  it('enforces the gap on both axes', () => {
    // 'AB' is 16px wide; x=19 leaves exactly 3px of horizontal gap.
    const left = label({ text: 'AB', x: 0, baseline: 40 });
    const edge = label({ text: 'AB', x: 19, baseline: 40, priority: OVERLAY_LABEL_PRIORITY.interaction });
    const tooClose = label({ text: 'AB', x: 18.9, baseline: 40, priority: OVERLAY_LABEL_PRIORITY.interaction });
    const below = label({ text: 'AB', x: 0, baseline: 40 + 14 + 3, priority: OVERLAY_LABEL_PRIORITY.interaction });
    const belowClose = label({ text: 'AB', x: 0, baseline: 40 + 14 + 2.9, priority: OVERLAY_LABEL_PRIORITY.interaction });

    const horizontal = layoutOverlayLabels([left, edge, tooClose], VIEWPORT);
    expect(horizontal.accepted).toEqual([left, edge]);
    expect(horizontal.rejected).toEqual([tooClose]);

    const vertical = layoutOverlayLabels([left, below, belowClose], VIEWPORT);
    expect(vertical.accepted).toEqual([left, below]);
    expect(vertical.rejected).toEqual([belowClose]);
  });

  it('keeps non-overlapping labels of mixed priority in input order', () => {
    const interaction = label({ text: 'Salt bridge', x: 0, baseline: 40, priority: OVERLAY_LABEL_PRIORITY.interaction });
    const atom = label({ text: 'ATOM', x: 150, baseline: 40, priority: OVERLAY_LABEL_PRIORITY.atom });
    const pocket = label({ text: 'GLY A:10', x: 250, baseline: 40, priority: OVERLAY_LABEL_PRIORITY.pocketMarker });
    const result = layoutOverlayLabels([interaction, atom, pocket], VIEWPORT);
    expect(result.accepted).toEqual([interaction, atom, pocket]);
    expect(result.rejected).toEqual([]);
  });

  it('is deterministic and does not mutate the input', () => {
    const input = [
      label({ text: 'MK1 C1', x: 100, baseline: 100, priority: OVERLAY_LABEL_PRIORITY.atom }),
      label({ text: 'Hydrophobic', x: 104, baseline: 100, priority: OVERLAY_LABEL_PRIORITY.interaction }),
      label({ text: '3.20 Å', x: 108, baseline: 104, priority: OVERLAY_LABEL_PRIORITY.measurement }),
      label({ text: 'ASP 25 B:25', x: 112, baseline: 108, priority: OVERLAY_LABEL_PRIORITY.pocketMarker }),
      label({ text: 'Salt bridge', x: 300, baseline: 200, priority: OVERLAY_LABEL_PRIORITY.interaction }),
    ];
    const snapshot = input.map((item) => ({ ...item }));
    const first = layoutOverlayLabels(input, VIEWPORT);
    const second = layoutOverlayLabels(input, VIEWPORT);
    expect(second).toEqual(first);
    expect(first.accepted).toEqual([input[0], input[4]]);
    expect(first.rejected).toEqual([input[1], input[2], input[3]]);
    expect(input).toEqual(snapshot);
  });
});
