/**
 * Second viewport: the pinned revision of a comparison.
 *
 * The revision on display stays in the main viewport; this one shows the
 * revision the user picked, coloured on the fixed scale of the comparison, so
 * the same colour means the same magnitude in the table and in both structures.
 * A comparison whose two sides did not use the same method is refused here too,
 * because a like-for-like reading is the whole point of the second viewport.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { session, useStudio } from '@/stores/studioStore';
import { compareResults, type TmolComparison } from '@/tmol/analysis';
import {
  CompareViewport as CompareViewportController,
  type CompareViewportRequest,
} from '@/tmol/compareViewport';
import { currentRevision } from '@/tmol/revisions';
import { resultKey, useTmolStore } from '@/tmol/store';
import './CompareViewport.css';

type CompareState =
  | { kind: 'idle' }
  | { kind: 'blocked'; reasons: string[] }
  | {
      kind: 'ready';
      revision: number;
      baseRevision: number;
      comparison: TmolComparison;
      request: CompareViewportRequest;
    };

export function CompareViewport() {
  const compare = useTmolStore((state) => state.compare);
  const revisions = useTmolStore((state) => state.revisions);
  const results = useTmolStore((state) => state.results);
  const setCompare = useTmolStore((state) => state.setCompare);
  const background = useStudio((state) => state.lighting.background);

  const containerRef = useRef<HTMLDivElement>(null);
  const controllerRef = useRef<CompareViewportController | null>(null);
  const [error, setError] = useState<string | null>(null);

  const state = useMemo<CompareState>(() => {
    if (!compare) return { kind: 'idle' };
    const history = revisions[compare.objectId];
    const shown = currentRevision(history);
    const pinned = history?.entries.find((entry) => entry.index === compare.revision) ?? null;
    const base = shown ? (results[resultKey(compare.objectId, shown.index)] ?? null) : null;
    const other = results[resultKey(compare.objectId, compare.revision)] ?? null;
    if (!history || !shown || !pinned || !base?.result || !other?.result) return { kind: 'idle' };

    const comparison = compareResults(base.result, other.result, {
      range: compare.range,
      mode: compare.mode,
    });
    if (!comparison.comparable) return { kind: 'blocked', reasons: comparison.reasons };

    const colors = new Map<string, string>();
    for (const row of comparison.rows) colors.set(`${row.chain}|${row.resi}`, row.color);
    return {
      kind: 'ready',
      revision: pinned.index,
      baseRevision: shown.index,
      comparison,
      request: {
        name: `${pinned.label} v${pinned.index}`,
        format: pinned.format,
        sourceText: pinned.text,
        colors,
        background,
      },
    };
  }, [compare, revisions, results, background]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || state.kind !== 'ready') return;
    const controller = new CompareViewportController();
    controllerRef.current = controller;
    let cancelled = false;
    setError(null);
    void controller
      .open(container, {
        ...state.request,
        onError: (message) => {
          if (!cancelled) setError(message);
        },
      })
      .catch((cause: unknown) => {
        if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause));
      });
    return () => {
      cancelled = true;
      controllerRef.current = null;
      void controller.close();
    };
  }, [state]);

  if (state.kind === 'idle') return null;

  const close = (
    <button
      type="button"
      className="ms-icon-btn ms-icon-btn--sm"
      aria-label="Close comparison viewport"
      title="Close comparison viewport"
      onClick={() => setCompare(null)}
    >
      <X size={14} />
    </button>
  );

  if (state.kind === 'blocked') {
    return (
      <section className="ms-compare" data-testid="tmol-compare-viewport" aria-label="Comparison viewport">
        <div className="ms-compare__bar">
          <span className="ms-compare__title">Comparison refused</span>
          {close}
        </div>
        <p className="ms-error-text" role="alert">
          {state.reasons.join(' ')}
        </p>
      </section>
    );
  }

  return (
    <section className="ms-compare" data-testid="tmol-compare-viewport" aria-label="Comparison viewport">
      <div className="ms-compare__canvas" ref={containerRef} />
      <div className="ms-compare__bar">
        <span className="ms-compare__title">
          v{state.revision} vs v{state.baseRevision} · {state.comparison.method.scoreFunction} · Δ scale ±
          {state.comparison.range.toFixed(2)}
        </span>
        <button
          type="button"
          className="ms-btn ms-btn--sm"
          onClick={() => controllerRef.current?.matchCamera(session.cameraSnapshot())}
        >
          Match camera
        </button>
        {close}
      </div>
      {error ? (
        <p className="ms-error-text" role="alert">
          {error}
        </p>
      ) : null}
    </section>
  );
}
