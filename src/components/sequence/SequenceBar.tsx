import { Activity } from 'lucide-react';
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

  const selectChain = (objectId: string, chain: string) => {
    void safeCall(
      () =>
        studioApi.selectTarget({
          kind: 'expression',
          expression: `(object ${quoteSel(objectId)} and chain ${quoteSel(chain)})`,
          label: `Chain ${chain}`,
        }),
      'Select chain',
    );
  };

  const selectResidue = (objectId: string, chain: string, resi: string, add: boolean) => {
    void safeCall(
      () =>
        studioApi.selectTarget(
          {
            kind: 'expression',
            expression: `(object ${quoteSel(objectId)} and chain ${quoteSel(chain)} and resi ${quoteSel(resi)})`,
            label: `Residue ${chain}:${resi}`,
          },
          add ? 'add' : 'replace',
        ),
      'Select residue',
    );
  };

  return (
    <section
      className={classNames('ms-seq', activeTool === 'sequence' && 'is-focused')}
      aria-label="Sequence and 1D analysis track"
      data-testid="sequence-bar"
    >
      <div className="ms-seq__head">
        <span className="ms-seq__badge">
          <Activity size={16} />
          1D
        </span>
        <span className="ms-seq__title">Sequence</span>

        <div className="ms-seq__objects">
          {objects.length === 0 ? (
            <span className="ms-seq__empty">No structure loaded — chain map appears after fetch or load.</span>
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
                    ? `Chain ${chain} · ${selectedAtomCount}/${atomCount} atoms selected — click to replace selection with this chain`
                    : `Chain ${chain} · ${atomCount} atoms — click to select this chain`;
                  return (
                    <button
                      key={chain}
                      type="button"
                      className={classNames('ms-seq__chain', active && 'is-active')}
                      aria-pressed={active}
                      title={title}
                      onClick={() => selectChain(object.id, chain)}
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
            title="Current selection — click to focus"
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
            return (
              <div className="ms-seq__row" key={`${seq.objectId}:${seq.chain}`}>
                <span className="ms-seq__row-label" title={object?.name ?? seq.objectId}>
                  {objects.length > 1 ? `${object?.name ?? seq.objectId} · ` : ''}
                  <button
                    type="button"
                    className="ms-seq__row-chain"
                    title={`Select chain ${seq.chain}`}
                    onClick={() => selectChain(seq.objectId, seq.chain)}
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
                            !residue.polymer && 'is-ligand',
                          )}
                          aria-label={`${residue.resn} ${seq.chain}:${residue.resi}`}
                          aria-pressed={residue.selected}
                          title={`${residue.resn} ${seq.chain}:${residue.resi} — click to select, Shift+click to add`}
                          onClick={(event) => selectResidue(seq.objectId, seq.chain, residue.resi, event.shiftKey)}
                        >
                          {residue.code}
                        </button>
                      </span>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        <div className="ms-seq__track ms-seq__track--empty" data-testid="sequence-empty">
          Residue sequences appear here once a structure is loaded.
        </div>
      )}
    </section>
  );
}