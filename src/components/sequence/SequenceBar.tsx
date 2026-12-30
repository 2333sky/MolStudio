import { useRef, type CSSProperties } from 'react';
import { studioApi, useStudio } from '@/stores/studioStore';
import { safeCall } from '@/app/actions';
import { classNames } from '@/app/format';
import { quoteSel } from '@/selection/apply';
import type { TargetRef } from '@/domain/types';
import './SequenceBar.css';

/** Residue-number tick shown above the sequence, PyMOL-style (every 10th). */
function numberTick(resi: string, index: number): string | null {
  if (index === 0) return resi;
  const numeric = Number.parseInt(resi, 10);
  if (Number.isFinite(numeric) && numeric % 10 === 0) return String(numeric);
  return null;
}

export function SequenceBar() {
  const objects = useStudio((state) => state.objects);
  const chains = useStudio((state) => state.chains);
  const sequences = useStudio((state) => state.sequences);
  const selection = useStudio((state) => state.selection);
  const activeTool = useStudio((state) => state.activeTool);

  const selectionActive = selection.atomCount > 0;

  // PyMOL-style range anchor: the last plain-clicked residue index per chain.
  // Shift+click selects every residue between the anchor and the clicked one.
  const anchorRef = useRef<Map<string, number>>(new Map());

  const selectChain = (objectId: string, chain: string, additive = false) => {
    void safeCall(
      () =>
        studioApi.selectTarget(
          {
            kind: 'expression',
            expression: `(object ${quoteSel(objectId)} and chain ${quoteSel(chain)})`,
            label: `Chain ${chain}`,
          },
          additive ? 'add' : 'replace',
        ),
      'Select chain',
    );
  };

  const selectResidue = (
    objectId: string,
    chain: string,
    residues: { resi: string }[],
    index: number,
    shift: boolean,
    additive: boolean,
  ) => {
    const anchorKey = `${objectId}:${chain}`;
    const anchor = anchorRef.current.get(anchorKey);
    const useRange = shift && anchor !== undefined && anchor !== index;
    const lo = useRange ? Math.min(anchor!, index) : index;
    const hi = useRange ? Math.max(anchor!, index) : index;
    const resiExpr =
      lo === hi
        ? quoteSel(residues[lo].resi)
        : `${residues[lo].resi}-${residues[hi].resi}`;
    const label =
      lo === hi
        ? `Residue ${chain}:${residues[lo].resi}`
        : `Residues ${chain}:${residues[lo].resi}-${residues[hi].resi}`;
    // A plain click (or a shift-click without an anchor) moves the anchor;
    // a range selection keeps the anchor so further shift-clicks re-range.
    if (!useRange) anchorRef.current.set(anchorKey, index);
    // Ctrl/Cmd+click adds to the current selection (multi-site picking);
    // plain click replaces, Shift+click extends a range from the anchor.
    const mode = additive ? 'add' : 'replace';
    void safeCall(
      () =>
        studioApi.selectTarget(
          {
            kind: 'expression',
            expression: `(object ${quoteSel(objectId)} and chain ${quoteSel(chain)} and resi ${resiExpr})`,
            label,
          },
          mode,
        ),
      'Select residue',
    );
  };

  return (
    <section
      className={classNames('ms-seq', activeTool === 'sequence' && 'is-focused')}
      aria-label="Sequence"
      data-testid="sequence-bar"
    >
      <div className="ms-seq__head">
        <span
          className="ms-seq__title"
          title="Click a residue to select it · Shift+click for a range · Ctrl/⌘+click to add"
        >
          Sequence
        </span>

        <div className="ms-seq__objects">
          {objects.length === 0 ? (
            <span className="ms-seq__empty">No structure loaded</span>
          ) : (
            objects.map((object) => (
              <div className="ms-seq__object" key={object.id}>
                <span className="ms-seq__object-name" title={object.name}>
                  {object.name}
                </span>
                {object.chains.map((chain) => {
                  const chainSummary = chains.find(
                    (entry) => entry.objectId === object.id && entry.chain === chain,
                  );
                  const active = (chainSummary?.selectedAtomCount ?? 0) > 0;
                  const atomCount = chainSummary?.atomCount ?? 0;
                  const selectedAtomCount = chainSummary?.selectedAtomCount ?? 0;
                  const title = active
                    ? `Chain ${chain} · ${selectedAtomCount}/${atomCount} atoms`
                    : `Chain ${chain} · ${atomCount} atoms`;
                  const seq = sequences.find(
                    (entry) => entry.objectId === object.id && entry.chain === chain,
                  );
                  const residueSelected = seq
                    ? seq.residues.filter((residue) => residue.selected).length
                    : 0;
                  const rawRatio =
                    seq && seq.residues.length > 0
                      ? residueSelected / seq.residues.length
                      : atomCount > 0
                        ? selectedAtomCount / atomCount
                        : 0;
                  const ratio = Math.min(1, Math.max(0, Math.round(rawRatio * 1000) / 1000));
                  return (
                    <button
                      key={chain}
                      type="button"
                      className={classNames('ms-seq__chain', active && 'is-active')}
                      aria-pressed={active}
                      title={title}
                      style={{ '--ms-chain-sel': String(ratio) } as CSSProperties}
                      onClick={(event) => selectChain(object.id, chain, event.ctrlKey || event.metaKey)}
                    >
                      {chain}
                    </button>
                  );
                })}
              </div>
            ))
          )}
        </div>

        <div className="ms-seq__spacer" />

        {selectionActive ? (
          <button
            type="button"
            className="ms-seq__selection"
            title="Focus the selection"
            onClick={() => {
              const target: TargetRef = { kind: 'current-selection' };
              void safeCall(() => studioApi.focusTarget(target), 'Focus selection');
            }}
          >
            <span className="ms-seq__selection-dot" aria-hidden="true" />
            (sele) {selection.residueCount} res · {selection.atomCount} atoms
          </button>
        ) : null}
      </div>

      {sequences.length > 0 ? (
        <div className="ms-seq__rows" data-testid="sequence-rows" aria-label="Residue sequences">
          {sequences.map((seq) => {
            const object = objects.find((o) => o.id === seq.objectId);
            const rowActive = seq.residues.some((residue) => residue.selected);
            return (
              <div className="ms-seq__row" key={`${seq.objectId}:${seq.chain}`}>
                <span className="ms-seq__row-label" title={object?.name ?? seq.objectId}>
                  {objects.length > 1 ? `${object?.name ?? seq.objectId} · ` : ''}
                  <button
                    type="button"
                    className={classNames('ms-seq__row-chain', rowActive && 'is-active')}
                    aria-pressed={rowActive}
                    title={`Chain ${seq.chain}`}
                    onClick={(event) => selectChain(seq.objectId, seq.chain, event.ctrlKey || event.metaKey)}
                  >
                    {seq.chain}
                  </button>
                </span>
                <div className="ms-seq__residues">
                  {seq.residues.map((residue, index) => {
                    const tick = numberTick(residue.resi, index);
                    return (
                      <span className="ms-seq__cell" key={residue.resi}>
                        <span className="ms-seq__resnum" aria-hidden="true">
                          {tick ?? ''}
                        </span>
                        <button
                          type="button"
                          className={classNames(
                            'ms-seq__residue',
                            residue.selected && 'is-selected',
                            residue.hovered && 'is-hovered',
                            !residue.polymer && 'is-ligand',
                          )}
                          aria-label={`${residue.resn} ${seq.chain}:${residue.resi}`}
                          aria-pressed={residue.selected}
                          title={`${residue.resn} ${seq.chain}:${residue.resi}`}
                          onClick={(event) =>
                            selectResidue(
                              seq.objectId,
                              seq.chain,
                              seq.residues,
                              index,
                              event.shiftKey,
                              event.ctrlKey || event.metaKey,
                            )
                          }
                        >
                          {residue.code}
                        </button>
                        {residue.selected ? (
                          <span className="ms-seq__sel-bar" aria-hidden="true" />
                        ) : null}
                      </span>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      ) : objects.length > 0 ? (
        <div className="ms-seq__track ms-seq__track--empty" data-testid="sequence-empty">
          No sequence yet
        </div>
      ) : null}
    </section>
  );
}
