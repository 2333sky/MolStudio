import { useEffect, useRef, useState } from 'react';
import type {
  FormEvent,
  KeyboardEvent as ReactKeyboardEvent,
  PointerEvent as ReactPointerEvent,
  ReactNode,
} from 'react';
import {
  Atom,
  BarChart3,
  CaseUpper,
  Check,
  ChevronDown,
  ChevronRight,
  Compass,
  Copy,
  CopyPlus,
  Crosshair,
  Eraser,
  Eye,
  EyeOff,
  FileDown,
  Hash,
  Highlighter,
  Layers,
  Link2,
  PanelRightClose,
  PanelRightOpen,
  Pencil,
  Percent,
  Tag,
  Tags,
  TextCursorInput,
  Trash2,
  Type,
  X,
  ZoomIn,
  type LucideIcon,
} from 'lucide-react';
import { Button } from '@astryxdesign/core/Button';
import { TextInput } from '@astryxdesign/core/TextInput';
import { REP_INFO, REP_LABEL } from '@/domain/constants';
import type { OutlinerRow, RepKind } from '@/domain/types';
import { studioApi, useStudio } from '@/stores/studioStore';
import { safeCall } from '@/app/actions';
import { runCommandFromUi } from '@/app/commands';
import { classNames } from '@/app/format';
import { targetToExpression } from '@/app/targetExpression';
import { useUiStore } from '@/app/uiStore';
import { ColorCascadeMenu } from '@/components/common/ColorCascadeMenu';
import { buildColorMenu } from '@/components/common/colorMenuTree';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { Modal } from '@/components/common/Modal';
import { Popover } from '@/components/common/Popover';
import { RepGlyph } from '@/components/common/RepGlyph';
import { ResultsSection } from '@/components/results/ResultsSection';
import { buildActionFindModifyNodes } from './actionMenuTree';

type LetterKind = 'A' | 'S' | 'H' | 'L' | 'C';

const LETTERS: ReadonlyArray<{ kind: LetterKind; label: string }> = [
  { kind: 'A', label: 'Action' },
  { kind: 'S', label: 'Show representation' },
  { kind: 'H', label: 'Hide' },
  { kind: 'L', label: 'Label' },
  { kind: 'C', label: 'Color' },
];

interface OpenPopover {
  rowId: string;
  kind: LetterKind;
  anchor: HTMLElement;
}

function displayLabel(row: OutlinerRow): string {
  if (row.kind === 'selection') return '(sele)';
  if (row.kind === 'named-selection') return `(${row.label})`;
  return row.label;
}

/** Quote a name for the command layer when it is not a bare word. */
function quoteName(name: string): string {
  return /^[A-Za-z0-9_][A-Za-z0-9_.\-]*$/.test(name) ? name : `"${name.replace(/"/g, '\\"')}"`;
}

/** Rename dialog for objects, named selections and the temporary (sele). */
function RenameDialog({ row, onClose }: { row: OutlinerRow; onClose: () => void }) {
  const namedId = row.target.kind === 'named-selection' ? row.target.selectionId : null;
  const objectId = row.target.kind === 'object' ? row.target.objectId : null;
  const [value, setValue] = useState(row.label);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const title = objectId ? 'Rename object' : namedId ? 'Rename selection' : 'Save selection as';

  const onSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const name = value.trim();
    if (!name) {
      setError('Enter a name.');
      return;
    }
    setBusy(true);
    try {
      if (objectId) {
        const outcome = await studioApi.executeCommand(
          `set_name ${quoteName(row.label)}, ${quoteName(name)}`,
          'gui',
        );
        if (outcome.status === 'error') {
          setError(outcome.message || 'Rename failed.');
          setBusy(false);
          return;
        }
      } else if (namedId) await studioApi.renameSelection(namedId, name);
      else await studioApi.saveSelectionAs(name);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };

  return (
    <Modal title={title} subtitle={displayLabel(row)} onClose={onClose} width={380}>
      <form className='ms-rename-form' onSubmit={(e) => void onSubmit(e)}>
        <TextInput
          label={title}
          value={value}
          onChange={(next) => {
            setValue(next);
            if (error) setError(null);
          }}
          onFocus={(e) => (e.currentTarget as HTMLInputElement).select()}
          placeholder='binding_site'
          isDisabled={busy}
          hasAutoFocus
          hasSpellCheck={false}
          autoComplete='off'
          status={error ? { type: 'error', message: error } : undefined}
        />
        <div className='ms-rename-form__actions'>
          <Button label='Cancel' variant='secondary' onClick={onClose} isDisabled={busy} />
          <Button
            type='submit'
            label={namedId || objectId ? 'Rename' : 'Save'}
            variant='primary'
            isDisabled={busy}
            isLoading={busy}
          />
        </div>
      </form>
    </Modal>
  );
}

interface MenuButtonProps {
  icon: ReactNode;
  label: string;
  detail?: string;
  danger?: boolean;
  disabled?: boolean;
  checked?: boolean;
  title?: string;
  onClick: () => void;
}

function MenuButton({ icon, label, detail, danger, disabled, checked, title, onClick }: MenuButtonProps) {
  return (
    <button
      type='button'
      role={checked === undefined ? 'menuitem' : 'menuitemcheckbox'}
      aria-checked={checked}
      className={classNames('ms-menu__item', danger && 'ms-menu__item--danger')}
      disabled={disabled}
      title={title}
      onClick={onClick}
    >
      <span className='ms-menu__icon' aria-hidden='true'>{icon}</span>
      <span className='ms-menu__label'>{label}</span>
      {detail && <span className='ms-menu__detail'>{detail}</span>}
      {checked !== undefined && (
        <span className='ms-menu__check' aria-hidden='true'>
          {checked ? <Check size={15} /> : null}
        </span>
      )}
    </button>
  );
}

export function ObjectPanel() {
  const { setRightWidth } = useUiStore.getState();
  const outliner = useStudio((s) => s.outliner);
  const namedSelections = useStudio((s) => s.namedSelections);
  const results = useStudio((s) => s.results);
  const objects = useStudio((s) => s.objects);
  const selection = useStudio((s) => s.selection);
  const project = useStudio((s) => s.project);
  const stats = useStudio((s) => s.stats);
  const rightCollapsed = useStudio((s) => s.rightCollapsed);
  const rightWidth = useUiStore((s) => s.rightWidth);
  const [popover, setPopover] = useState<OpenPopover | null>(null);
  const [renameRow, setRenameRow] = useState<OutlinerRow | null>(null);
  const [deleteRow, setDeleteRow] = useState<OutlinerRow | null>(null);
  const [propsOpen, setPropsOpen] = useState(false);
  const dragRef = useRef<{ startX: number; startWidth: number } | null>(null);

  // Close a letter popover if its row disappears (structure/selection deleted).
  useEffect(() => {
    setPopover((current) => {
      if (!current) return null;
      return outliner.some((row) => row.id === current.rowId) ? current : null;
    });
  }, [outliner]);

  if (rightCollapsed) {
    return (
      <aside className='ms-right ms-right--collapsed' data-testid='right-panel' data-collapsed='true' aria-label='Objects and overlays (collapsed)'>
        <button
          type='button'
          className='ms-icon-btn ms-right__expand'
          onClick={() => studioApi.setRightCollapsed(false)}
          aria-label='Expand Objects & overlays panel'
          title='Expand Objects & overlays'
        >
          <PanelRightOpen size={16} />
        </button>
        <span className='ms-right__collapsed-label' aria-hidden='true'>
          Objects
        </span>
      </aside>
    );
  }

  const togglePopover = (rowId: string, kind: LetterKind, anchor: HTMLElement) => {
    setPopover((current) =>
      current && current.rowId === rowId && current.kind === kind ? null : { rowId, kind, anchor },
    );
  };

  const openPopover = (rowId: string, kind: LetterKind, anchor: HTMLElement) => {
    setPopover((current) => {
      if (current && current.rowId === rowId && current.kind === kind) return current;
      return { rowId, kind, anchor };
    });
  };

  const closePopover = () => setPopover(null);

  const onResizePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = { startX: event.clientX, startWidth: rightWidth };
  };

  const onResizePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    setRightWidth(drag.startWidth + (drag.startX - event.clientX));
  };

  const endResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    dragRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const onResizeKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      setRightWidth(rightWidth + 16);
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      setRightWidth(rightWidth - 16);
    } else if (event.key === 'Home') {
      event.preventDefault();
      setRightWidth(320);
    } else if (event.key === 'End') {
      event.preventDefault();
      setRightWidth(480);
    }
  };

  const popoverRow = popover ? outliner.find((row) => row.id === popover.rowId) : undefined;

  return (
    <aside
      className='ms-right'
      data-testid='right-panel'
      data-collapsed='false'
      style={{ width: rightWidth }}
      aria-label='Objects and overlays'
    >
      <div
        className='ms-right__resizer'
        role='separator'
        aria-orientation='vertical'
        aria-label='Resize Objects & overlays panel'
        aria-valuemin={320}
        aria-valuemax={480}
        aria-valuenow={rightWidth}
        tabIndex={0}
        onPointerDown={onResizePointerDown}
        onPointerMove={onResizePointerMove}
        onPointerUp={endResize}
        onPointerCancel={endResize}
        onKeyDown={onResizeKeyDown}
        onDoubleClick={() => setRightWidth(360)}
        title='Drag to resize · double-click to reset'
      />

      <header className='ms-right__header'>
        <h2 className='ms-right__title'>Objects &amp; overlays</h2>
        <button
          type='button'
          className='ms-icon-btn ms-icon-btn--sm'
          onClick={() => studioApi.setRightCollapsed(true)}
          aria-label='Collapse Objects & overlays panel'
          title='Collapse Objects & overlays'
        >
          <PanelRightClose size={16} />
        </button>
      </header>

      <div className='ms-right__body'>
        <ul className='ms-outliner' aria-label='Structure objects'>
          {outliner.map((row) => {
            const isActive = popover?.rowId === row.id;
            const target = row.target;
            const namedSelection =
              target.kind === 'named-selection'
                ? namedSelections.find((ns) => ns.id === target.selectionId)
                : undefined;
            const objectId = row.kind === 'object' && row.target.kind === 'object' ? row.target.objectId : null;
            const rowActivePopover = isActive ? popover?.kind : undefined;
            const lettersDisabled = row.kind === 'all' && objects.length === 0;
            const namedExpression =
              row.kind === 'named-selection' ? (row.expression ?? namedSelection?.expression) : undefined;
            const labelTitle = namedExpression
              ? `${displayLabel(row)} — ${namedExpression}. Double-click to focus.`
              : 'Double-click to focus';
            return (
              <li key={row.id} className='ms-outliner__item'>
                <div
                  className={classNames(
                    'ms-outliner__row',
                    isActive && 'is-active',
                    row.kind === 'selection' && 'is-selected',
                    row.kind === 'object' && row.selectionActive && 'is-partial',
                    row.highlighted && 'is-highlighted',
                    row.kind === 'object' && !row.visible && 'ms-outliner__row--hidden',
                    row.kind === 'named-selection' && row.atomCount === 0 && 'ms-outliner__row--muted',
                  )}
                  data-testid='outliner-row'
                  data-row-id={row.id}
                  data-row-kind={row.kind}
                  onContextMenu={(event) => {
                    if (row.kind === 'all') return;
                    event.preventDefault();
                    openPopover(row.id, 'A', event.currentTarget);
                  }}
                >
                  {objectId !== null ? (
                    <button
                      type='button'
                      className='ms-outliner__eye'
                      aria-label={row.visible ? `Hide ${row.label}` : `Show ${row.label}`}
                      aria-pressed={row.visible}
                      title={row.visible ? 'Visible — click to hide object' : 'Hidden — click to show object'}
                      onClick={() =>
                        void safeCall(() => studioApi.setObjectVisible(objectId, !row.visible))
                      }
                    >
                      {row.visible ? <Eye size={16} /> : <EyeOff size={16} />}
                    </button>
                  ) : row.kind === 'named-selection' ? (
                    <button
                      type='button'
                      className={classNames('ms-outliner__eye', namedSelection?.highlightEnabled && 'is-on')}
                      aria-label={
                        namedSelection?.highlightEnabled
                          ? `Turn off highlight for ${row.label}`
                          : `Highlight ${row.label}`
                      }
                      aria-pressed={Boolean(namedSelection?.highlightEnabled)}
                      title='Toggle selection highlight (does not change molecule visibility)'
                      disabled={!namedSelection}
                      onClick={() => {
                        if (namedSelection) studioApi.toggleSelectionHighlight(namedSelection.id);
                      }}
                    >
                      <Highlighter size={16} />
                    </button>
                  ) : row.kind === 'selection' ? (
                    <span className='ms-outliner__eye ms-outliner__eye--placeholder' aria-hidden='true'>
                      <span className='ms-outliner__sele-dot' />
                    </span>
                  ) : (
                    <span className='ms-outliner__spacer' aria-hidden='true' />
                  )}

                  <button
                    type='button'
                    className='ms-outliner__label'
                    title={labelTitle}
                    onDoubleClick={() => void safeCall(() => studioApi.focusTarget(row.target))}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        void safeCall(() => studioApi.focusTarget(row.target));
                      }
                    }}
                  >
                    {displayLabel(row)}
                  </button>

                  <span className={classNames('ms-outliner__letters', lettersDisabled && 'is-disabled')}>
                    {LETTERS.map(({ kind, label }) => (
                      <button
                        key={kind}
                        type='button'
                        className={classNames(
                          'ms-outliner__letter',
                          kind === 'C' && 'ms-outliner__letter--color',
                          rowActivePopover === kind && 'is-active',
                        )}
                        disabled={lettersDisabled}
                        aria-label={`${label} for ${displayLabel(row)}`}
                        aria-haspopup='true'
                        aria-expanded={rowActivePopover === kind}
                        title={lettersDisabled ? 'Load a structure first' : `${label} (${kind})`}
                        onClick={(e) => togglePopover(row.id, kind, e.currentTarget)}
                      >
                        {kind}
                        {kind === 'C' && (
                          <span
                            className={classNames(
                              'ms-outliner__dot',
                              row.colorMixed && 'is-mixed',
                              !row.colorMixed && !row.color && 'is-none',
                            )}
                            style={!row.colorMixed && row.color ? { background: row.color } : undefined}
                            aria-hidden='true'
                          />
                        )}
                      </button>
                    ))}
                  </span>
                </div>

                {row.kind !== 'all' && row.activeReps.length > 0 && (
                  <div className='ms-outliner__reps'>
                    {row.activeReps.map((kind) => (
                      <span key={kind} className='ms-rep-chip'>
                        <RepGlyph kind={kind} size={14} />
                        <span className='ms-rep-chip__label'>{REP_LABEL[kind]}</span>
                        <button
                          type='button'
                          className='ms-rep-chip__remove'
                          aria-label={`Hide ${REP_LABEL[kind]} representation on ${displayLabel(row)}`}
                          title={`Hide ${REP_LABEL[kind]}`}
                          onClick={() =>
                            void safeCall(() => studioApi.removeRepChip(row.id, kind as RepKind))
                          }
                        >
                          <X size={14} />
                        </button>
                      </span>
                    ))}
                  </div>
                )}
              </li>
            );
          })}
        </ul>

        {objects.length === 0 && (
          <p className='ms-outliner__empty' data-testid='outliner-empty'>
            No structures loaded. Open a file or fetch a PDB ID to start.
          </p>
        )}

        <ResultsSection />
      </div>

      <section className='ms-properties' aria-label='Properties' data-testid='right-properties'>
        <button
          type='button'
          className='ms-properties__toggle'
          data-testid='properties-toggle'
          aria-expanded={propsOpen}
          aria-controls='ms-properties-list'
          onClick={() => setPropsOpen((v) => !v)}
        >
          {propsOpen ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
          <span>Properties</span>
        </button>
        {propsOpen && (
          <dl id='ms-properties-list' className='ms-properties__list'>
            <dt>Project</dt>
            <dd>
              {project.name}
              {project.dirty ? ' · modified' : ''}
            </dd>
            <dt>Objects</dt>
            <dd>{stats.objects}</dd>
            <dt>Atoms</dt>
            <dd>{stats.atoms.toLocaleString()}</dd>
            <dt>Residues</dt>
            <dd>{stats.residues.toLocaleString()}</dd>
            <dt>Selection</dt>
            <dd>
              {selection.atomCount === 0
                ? 'empty'
                : `${selection.residueCount} res · ${selection.atomCount} atoms`}
            </dd>
            <dt>Named selections</dt>
            <dd>{namedSelections.length}</dd>
          </dl>
        )}
      </section>

      {popover && popoverRow && (
        <Popover
          anchor={popover.anchor}
          onClose={closePopover}
          placement='bottom-end'
          role={popover.kind === 'A' || popover.kind === 'C' ? 'dialog' : 'menu'}
          ariaLabel={
            popover.kind === 'A'
              ? `Actions for ${displayLabel(popoverRow)}`
              : popover.kind === 'C'
                ? `Color for ${displayLabel(popoverRow)}`
                : popover.kind === 'S'
                  ? `Show representation for ${displayLabel(popoverRow)}`
                  : popover.kind === 'H'
                    ? `Hide for ${displayLabel(popoverRow)}`
                    : `Label for ${displayLabel(popoverRow)}`
          }
          width={
            popover.kind === 'C'
              ? 292
              : popover.kind === 'A'
                ? 264
                : popover.kind === 'S'
                  ? 248
                  : popover.kind === 'H'
                    ? 232
                    : 248
          }
          className={
            popover.kind === 'A' || popover.kind === 'C'
              ? 'ms-popover--flush'
              : 'ms-popover--scroll'
          }
        >
          <RowPopoverContent
            row={popoverRow}
            kind={popover.kind}
            namedSelectionId={
              popoverRow.target.kind === 'named-selection' ? popoverRow.target.selectionId : null
            }
            objects={objects}
            outliner={outliner}
            results={results}
            onClose={closePopover}
            onRequestRename={(target) => setRenameRow(target)}
            onRequestDeleteObject={(target) => setDeleteRow(target)}
          />
        </Popover>
      )}

      {renameRow && (
        <RenameDialog key={renameRow.id} row={renameRow} onClose={() => setRenameRow(null)} />
      )}
      {deleteRow && (
        <ConfirmDialog
          key={deleteRow.id}
          title={`Delete ${displayLabel(deleteRow)}`}
          message={`Remove ${deleteRow.label} and its representations?`}
          confirmLabel='Delete'
          danger
          onConfirm={() => safeCall(() => studioApi.deleteTarget(deleteRow.target))}
          onClose={() => setDeleteRow(null)}
        />
      )}
    </aside>
  );
}

interface RowPopoverContentProps {
  row: OutlinerRow;
  kind: LetterKind;
  namedSelectionId: string | null;
  objects: Array<{ id: string; hasPlddt: boolean; hasLigand: boolean }>;
  outliner: OutlinerRow[];
  results: Parameters<typeof targetToExpression>[1]['results'];
  onClose: () => void;
  onRequestRename: (row: OutlinerRow) => void;
  onRequestDeleteObject: (row: OutlinerRow) => void;
}

function RowPopoverContent({
  row,
  kind,
  namedSelectionId,
  objects,
  outliner,
  results,
  onClose,
  onRequestRename,
  onRequestDeleteObject,
}: RowPopoverContentProps) {
  const expression = targetToExpression(row.target, { outliner, results });
  const labelTarget = row.target.kind === 'current-selection' ? 'sele' : (expression ?? 'sele');
  const display = displayLabel(row);

  if (kind === 'C') {
    const colorTarget = expression ?? 'sele';
    // pLDDT is per structure: an object row only offers it when that object
    // carries the data; every other row spans the whole session.
    const rowObjectId = row.target.kind === 'object' ? row.target.objectId : null;
    const plddtAvailable = rowObjectId
      ? Boolean(objects.find((o) => o.id === rowObjectId)?.hasPlddt)
      : objects.some((o) => o.hasPlddt);
    const nodes = buildColorMenu({
      target: colorTarget,
      activeReps: row.activeReps as RepKind[],
      repColors: row.repColors,
      plddtAvailable,
      pickColor: (name) => {
        onClose();
        // PyMOL's menu colors with color_deep so stale <rep>_color overrides
        // cannot survive a named color choice.
        void runCommandFromUi(`color_deep ${name}, ${colorTarget}`, 'gui');
      },
      pickRepColor: (repKind, colorName) => {
        onClose();
        void safeCall(() => studioApi.colorRep(row.target, repKind, colorName));
      },
      clearRepColor: (repKind) => {
        onClose();
        void safeCall(() => studioApi.clearRepColor(row.target, repKind));
      },
      runScript: (script) => {
        onClose();
        void safeCall(async () => {
          const outcomes = await studioApi.executeScript(script, { atomic: true });
          const failed = outcomes.find((outcome) => outcome.status === 'error');
          if (failed) {
            useUiStore.getState().pushNotice(failed.message || 'Coloring failed.', 'error');
          }
        });
      },
    });
    return (
      <div className='ms-object-color'>
        <ColorCascadeMenu
          nodes={nodes}
          heading={`Color ${display}`}
          currentColor={row.colorMixed ? null : row.color}
          colorMixed={row.colorMixed}
          onDone={onClose}
        />
      </div>
    );
  }

  if (kind === 'S') {
    return (
      <div className='ms-menu'>
        <div className='ms-menu__heading'>Show on {display}</div>
        <MenuButton
          icon={<Layers size={16} strokeWidth={1.5} />}
          label='Everything'
          title='Show every representation on this target'
          onClick={() => {
            onClose();
            const expr = expression ?? 'all';
            void safeCall(async () => {
              const outcomes = await studioApi.executeScript(
                REP_INFO.map((rep) => `show ${rep.kind}, ${expr}`).join('\n'),
                { atomic: true },
              );
              const failed = outcomes.find((outcome) => outcome.status === 'error');
              if (failed) {
                useUiStore.getState().pushNotice(failed.message || 'Show everything failed.', 'error');
              }
            });
          }}
        />
        <div className='ms-menu__divider' role='separator' />
        {REP_INFO.map((rep) => (
          <MenuButton
            key={rep.kind}
            icon={<RepGlyph kind={rep.kind} size={16} />}
            label={rep.label}
            title={rep.hint}
            checked={row.activeReps.includes(rep.kind as RepKind)}
            onClick={() => {
              onClose();
              void safeCall(() => studioApi.showRep(row.target, rep.kind));
            }}
          />
        ))}
      </div>
    );
  }

  if (kind === 'H') {
    const shownReps = REP_INFO.filter((rep) => row.activeReps.includes(rep.kind as RepKind));
    return (
      <div className='ms-menu'>
        <div className='ms-menu__heading'>Hide on {display}</div>
        <MenuButton
          icon={<EyeOff size={16} strokeWidth={1.5} />}
          label='Hide everything'
          title='Hide all representations on this target'
          onClick={() => {
            onClose();
            void safeCall(() => studioApi.hideEverything(row.target));
          }}
        />
        {shownReps.length > 0 && (
          <>
            <div className='ms-menu__divider' role='separator' />
            {shownReps.map((rep) => (
              <MenuButton
                key={rep.kind}
                icon={<RepGlyph kind={rep.kind} size={16} />}
                label={rep.label}
                title={rep.hint}
                onClick={() => {
                  onClose();
                  void safeCall(() => studioApi.hideRep(row.target, rep.kind));
                }}
              />
            ))}
          </>
        )}
        <div className='ms-menu__divider' role='separator' />
        <MenuButton
          icon={<Eraser size={16} />}
          label='Clear labels'
          title='Clear labels on this target'
          onClick={() => {
            onClose();
            void runCommandFromUi(`label ${labelTarget}, ""`, 'gui');
          }}
        />
      </div>
    );
  }

  if (kind === 'L') {
    // PyMOL's L (label) menu — mol_labels in modules/pymol/menu.py — as plain
    // text items, each running the matching `label` command.
    const labelOptions: { expr: string; label: string; icon: LucideIcon }[] = [
      { expr: 'resn+"-"+resi', label: 'Residues', icon: Tag },
      { expr: 'oneletter+resi', label: 'Residues (one-letter)', icon: Type },
      { expr: 'chain', label: 'Chains', icon: Link2 },
      { expr: 'name', label: 'Atom name', icon: TextCursorInput },
      { expr: 'elem', label: 'Element symbol', icon: Atom },
      { expr: 'resn', label: 'Residue name', icon: Tags },
      { expr: 'oneletter', label: 'One-letter code', icon: CaseUpper },
      { expr: 'resi', label: 'Residue identifier', icon: Hash },
      { expr: '"%1.2f"%(b)', label: 'B-factor', icon: BarChart3 },
      { expr: '"%1.2f"%(q)', label: 'Occupancy', icon: Percent },
    ];
    return (
      <div className='ms-menu'>
        <div className='ms-menu__heading'>Label on {display}</div>
        <MenuButton
          icon={<Eraser size={16} strokeWidth={1.5} />}
          label='Clear'
          title={`label ${labelTarget}, ""`}
          onClick={() => {
            onClose();
            void runCommandFromUi(`label ${labelTarget}, ""`, 'gui');
          }}
        />
        <div className='ms-menu__divider' role='separator' />
        {labelOptions.map((option, index) => {
          const OptionIcon = option.icon;
          return (
            <MenuButton
              key={`${option.label}-${index}`}
              icon={<OptionIcon size={16} strokeWidth={1.5} />}
              label={option.label}
              title={`label ${labelTarget}, ${option.expr}`}
              onClick={() => {
                onClose();
                void runCommandFromUi(`label ${labelTarget}, ${option.expr}`, 'gui');
              }}
            />
          );
        })}
      </div>
    );
  }

  // kind === 'A'
  const canRename = row.kind === 'named-selection' || row.kind === 'selection' || row.kind === 'object';
  const canDelete = row.kind !== 'all';
  const isObject = row.kind === 'object' && row.target.kind === 'object';
  const objectTarget = row.target.kind === 'object' ? row.target : null;
  const objectView = objectTarget ? objects.find((o) => o.id === objectTarget.objectId) : undefined;
  const selectionTargetName = row.kind === 'named-selection' ? quoteName(row.label) : null;
  const findModifyNodes = expression
    ? buildActionFindModifyNodes({
        expression,
        selectionTargetName,
        isObject,
        hasLigand: Boolean(objectView?.hasLigand),
        runCommand: (cmd) => {
          void runCommandFromUi(cmd, 'gui');
        },
        onAddHydrogens: objectTarget
          ? () => {
              void safeCall(() => studioApi.addHydrogens(objectTarget.objectId));
            }
          : undefined,
        onRemoveHydrogens: objectTarget
          ? () => {
              void safeCall(() => studioApi.removeHydrogens(objectTarget.objectId));
            }
          : undefined,
      })
    : [];
  return (
    <div className='ms-a-menu'>
      <div className='ms-menu ms-menu--scroll ms-a-menu__scroll'>
        <MenuButton
          icon={<ZoomIn size={16} />}
          label='Zoom'
          title={expression ? `zoom ${expression}` : 'Zoom to target'}
          onClick={() => {
            onClose();
            void safeCall(() => studioApi.focusTarget(row.target));
          }}
        />
        <MenuButton
          icon={<Crosshair size={16} />}
          label='Center'
          disabled={!expression}
          title={expression ? `center ${expression}` : 'No command expression for this row'}
          onClick={() => {
            onClose();
            if (expression) void runCommandFromUi(`center ${expression}`, 'gui');
          }}
        />
        <MenuButton
          icon={<Compass size={16} />}
          label='Orient'
          disabled={!expression}
          title={expression ? `orient ${expression}` : 'No command expression for this row'}
          onClick={() => {
            onClose();
            if (expression) void runCommandFromUi(`orient ${expression}`, 'gui');
          }}
        />
        {isObject && expression && (
          <MenuButton
            icon={row.visible ? <EyeOff size={16} /> : <Eye size={16} />}
            label={row.visible ? 'Disable object' : 'Enable object'}
            title={expression ? `${row.visible ? 'disable' : 'enable'} ${expression}` : undefined}
            onClick={() => {
              onClose();
              void runCommandFromUi(`${row.visible ? 'disable' : 'enable'} ${expression}`, 'gui');
            }}
          />
        )}
        {(objectTarget || (!isObject && row.kind !== 'all' && expression)) && (
          <div className='ms-menu__divider' role='separator' />
        )}
        {objectTarget && (
          <MenuButton
            icon={<Copy size={16} />}
            label='Copy object'
            title='Duplicate this object'
            onClick={() => {
              onClose();
              void safeCall(() => studioApi.copyObject(objectTarget.objectId));
            }}
          />
        )}
        {!isObject && row.kind !== 'all' && expression && (
          <MenuButton
            icon={<CopyPlus size={16} />}
            label='Copy to object'
            title='Create a new object from this selection'
            onClick={() => {
              onClose();
              const safeBase = row.label.replace(/[^A-Za-z0-9_.-]/g, '_') || 'selection';
              void runCommandFromUi(`create ${safeBase}_obj, ${expression}`, 'gui');
            }}
          />
        )}
        {expression && (
          <MenuButton
            icon={<FileDown size={16} />}
            label='Save PDB'
            title={`save ${row.label}.pdb`}
            onClick={() => {
              onClose();
              const safeBase = row.label.replace(/[^A-Za-z0-9_.-]/g, '_') || 'structure';
              void runCommandFromUi(`save ${safeBase}.pdb, ${expression}`, 'gui');
            }}
          />
        )}
        {canRename && (
          <>
            <div className='ms-menu__divider' role='separator' />
            <MenuButton
              icon={<Pencil size={16} />}
              label='Rename…'
              title={row.kind === 'object' ? 'Rename object' : 'Rename or save selection'}
              onClick={() => {
                onClose();
                onRequestRename(row);
              }}
            />
          </>
        )}
        {canDelete && (
          <>
            <div className='ms-menu__divider' role='separator' />
            <MenuButton
              icon={<Trash2 size={16} />}
              label={row.kind === 'named-selection' ? 'Delete selection' : row.kind === 'selection' ? 'Clear selection' : 'Delete'}
              title={
                row.kind === 'object'
                  ? 'Delete this object (asks for confirmation)'
                  : row.kind === 'named-selection'
                    ? 'Delete this named selection'
                    : 'Clear the current selection'
              }
              danger
              onClick={() => {
                if (row.kind === 'named-selection' && namedSelectionId) {
                  onClose();
                  void safeCall(() => studioApi.deleteSelection(namedSelectionId));
                  return;
                }
                if (row.kind === 'selection') {
                  onClose();
                  void safeCall(() => studioApi.clearSelection());
                  return;
                }
                if (isObject) {
                  onClose();
                  onRequestDeleteObject(row);
                  return;
                }
                onClose();
                void safeCall(() => studioApi.deleteTarget(row.target));
              }}
            />
          </>
        )}
      </div>
      {findModifyNodes.length > 0 && (
        <div className='ms-a-menu__cascade'>
          <div className='ms-a-menu__section' aria-hidden='true'>Find &amp; modify</div>
          <ColorCascadeMenu
            nodes={findModifyNodes}
            heading=''
            currentColor={null}
            onDone={onClose}
          />
        </div>
      )}
    </div>
  );
}
