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
import { Camera, CircleAlert, X } from 'lucide-react';
import { Badge } from '@astryxdesign/core/Badge';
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
  /** Every open and close of this viewport, in order. */
  const queueRef = useRef<Promise<void>>(Promise.resolve());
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

  // What the viewport would load, as primitives: the plugin is only rebuilt
  // when one of them actually changes, never because a store object did.
  const viewKey = useMemo(() => {
    if (state.kind !== 'ready') return state.kind;
    const request = state.request;
    return JSON.stringify([
      state.kind,
      request.name,
      request.format,
      request.background,
      request.lighting ?? '',
      [...request.colors.entries()],
      request.sourceText,
    ]);
  }, [state]);

  useEffect(() => {
    const controller = controllerRef.current ?? new CompareViewportController();
    controllerRef.current = controller;
    const container = containerRef.current;
    if (!container || state.kind !== 'ready') return;
    let cancelled = false;
    setError(null);
    const run = queueRef.current.then(async () => {
      // The adapter removes the host class and clears the background only
      // after several awaits, so the teardown of what was on display has to
      // finish before the next mount adds them again.
      await controller.close();
      if (cancelled) return;
      await controller.open(container, {
        ...state.request,
        onError: (message) => {
          if (!cancelled) setError(message);
        },
      });
    });
    queueRef.current = run.then(
      () => undefined,
      () => undefined,
    );
    void run.catch((cause: unknown) => {
      if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause));
    });
    return () => {
      cancelled = true;
      // Queued behind the open that is still in flight, so it can never land
      // after the next effect has mounted its own viewport.
      const teardown = queueRef.current.then(() => controller.close());
      queueRef.current = teardown.then(
        () => undefined,
        () => undefined,
      );
    };
    // The key carries everything the request is made of; `state` is only read
    // for the request the key describes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewKey]);

  if (state.kind === 'idle') return null;

  const close = (
    <button
      type="button"
      className="ms-icon-btn ms-icon-btn--sm"
      aria-label="Close comparison viewport"
      title="Close comparison viewport"
      onClick={() => setCompare(null)}
    >
      <X size={14} aria-hidden="true" />
    </button>
  );

  if (state.kind === 'blocked') {
    return (
      <section className="ms-compare" data-testid="tmol-compare-viewport" aria-label="Comparison viewport">
        <div className="ms-compare__bar">
          <span className="ms-compare__title">Comparison refused</span>
          {close}
        </div>
        <p className="ms-error-text ms-compare__alert" role="alert">
          <CircleAlert size={15} aria-hidden="true" />
          <span>{state.reasons.join(' ')}</span>
        </p>
      </section>
    );
  }

  const title = `v${state.revision} vs v${state.baseRevision} · ${state.comparison.method.scoreFunction} · Δ scale ±${state.comparison.range.toFixed(2)}`;
  const modeTitle =
    state.comparison.mode === 'controlled'
      ? 'Controlled comparison: same method, parameters and numbering.'
      : 'Free comparison: method differences are listed in the comparison notes.';
  return (
    <section className="ms-compare" data-testid="tmol-compare-viewport" aria-label="Comparison viewport">
      <div className="ms-compare__bar">
        <div className="ms-compare__titles">
          <span className="ms-compare__title" title={title}>
            v{state.revision} vs v{state.baseRevision}
            <span className="ms-compare__meta">
              {' '}· {state.comparison.method.scoreFunction} · Δ scale ±
              {state.comparison.range.toFixed(2)}
            </span>
          </span>
          <span className="ms-compare__ramp" aria-hidden="true" title="Shared Δ colour scale" />
          <span className="ms-compare__mode-tip" title={modeTitle}>
            <Badge
              variant="neutral"
              className="ms-compare__mode"
              data-mode={state.comparison.mode}
              label={state.comparison.mode}
            />
          </span>
        </div>
        <button
          type="button"
          className="ms-btn ms-btn--sm ms-compare__camera"
          title="Align comparison camera with the main viewport"
          onClick={() => controllerRef.current?.matchCamera(session.cameraSnapshot())}
        >
          <Camera size={14} aria-hidden="true" />
          Match camera
        </button>
        {close}
      </div>
      {error ? (
        <p className="ms-error-text ms-compare__alert" role="alert">
          <CircleAlert size={15} aria-hidden="true" />
          <span>{error}</span>
        </p>
      ) : null}
      <div className="ms-compare__canvas" ref={containerRef} />
    </section>
  );
}
