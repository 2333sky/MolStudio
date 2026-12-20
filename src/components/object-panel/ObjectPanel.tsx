import { useEffect, useId, useRef, useState } from 'react';
import type {
  FormEvent,
  KeyboardEvent as ReactKeyboardEvent,
  PointerEvent as ReactPointerEvent,
  ReactNode,
} from 'react';
import {
  Atom,
  BookmarkPlus,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Crosshair,
  Eye,
  EyeOff,
  Highlighter,
  Layers,
  PanelRightClose,
  PanelRightOpen,
  Search,
  Tag,
  Trash2,
  X,
  ZoomIn,
} from 'lucide-react';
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
import { Popover } from '@/components/common/Popover';
import { RepGlyph } from '@/components/common/RepGlyph';
import { SelectionBuilder } from '@/components/panels/SelectionBuilder';
import { ResultsSection } from '@/components/results/ResultsSection';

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

/** Inline rename form for objects, named selections and the temporary (sele). */
function RenameForm({ row, onDone }: { row: OutlinerRow; onDone: () => void }) {
  const inputId = useId();
  const namedId = row.target.kind === 'named-selection' ? row.target.selectionId : null;
  const objectId = row.target.kind === 'object' ? row.target.objectId : null;
  const [value, setValue] = useState(row.label);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const onSubmit = async (event: FormEvent) => {
    event.preventDefault();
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
      onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };

  return (
    <form className='ms-rename-form' onSubmit={onSubmit}>
      <label className='ms-field__label' htmlFor={inputId}>
        {objectId ? 'Rename object' : namedId ? 'Rename selection' : 'Save selection as'}
      </label>
      <div className='ms-panel-form__row'>
        <input
          id={inputId}
          className='ms-input ms-input--sm'
          value={value}
          onChange={(e) => {
            setValue(e.target.value);
            setError(null);
          }}
          placeholder='binding_site'
          disabled={busy}
        />
        <button type='submit' className='ms-btn ms-btn--primary ms-btn--sm' disabled={busy}>
          {namedId || objectId ? 'Rename' : 'Save'}
        </button>
      </div>
      {error && <p className='ms-error-text'>{error}</p>}
    </form>
  );
}

interface MenuButtonProps {
  icon: ReactNode;
  label: string;
  detail?: string;
  danger?: boolean;
  disabled?: boolean;
  title?: string;
  onClick: () => void;
}

function MenuButton({ icon, label, detail, danger, disabled, title, onClick }: MenuButtonProps) {
  return (
    <button
      type='button'
      role='menuitem'
      className={classNames('ms-menu__item', danger && 'ms-menu__item--danger')}
      disabled={disabled}
      title={title}
      onClick={onClick}
    >
      <span className='ms-menu__icon'>{icon}</span>
      <span className='ms-menu__label'>{label}</span>
      {detail && <span className='ms-menu__detail'>{detail}</span>}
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
  const [propsOpen, setPropsOpen] = useState(false);
  const [saveOpen, setSaveOpen] = useState(false);
  const [saveName, setSaveName] = useState('');
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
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

  const clearSelection = () => {
    void safeCall(() => studioApi.clearSelection(), 'Clear selection');
  };

  const submitSave = async (event: FormEvent) => {
    event.preventDefault();
    const name = saveName.trim();
    if (!name) {
      setSaveError('Enter a name for the selection.');
      return;
    }
    setSaving(true);
    setSaveError(null);
    try {
      await studioApi.saveSelectionAs(name);
      setSaving(false);
      setSaveOpen(false);
      setSaveName('');
    } catch (error) {
      setSaving(false);
      setSaveError(error instanceof Error ? error.message : String(error));
    }
  };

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

                  {row.kind === 'selection' && row.atomCount ? (
                    <span className='ms-outliner__count' data-testid='sele-count'>
                      {row.residueCount} res · {row.atomCount} atoms
                    </span>
                  ) : null}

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

                {row.activeReps.length > 0 && (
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

        <section className='ms-right__section ms-sele' aria-label='Selection'>
          <div className='ms-sele__head'>
            <h3 className='ms-sele__heading'>Selection</h3>
            <div className='ms-sele__actions'>
              <button
                type='button'
                className='ms-btn ms-btn--ghost ms-btn--sm'
                data-testid='sele-clear'
                disabled={selection.atomCount === 0}
                title={
                  selection.atomCount === 0 ? 'Nothing is selected yet' : 'Clear the current selection'
                }
                onClick={clearSelection}
              >
                <X size={14} aria-hidden='true' />
                Clear selection
              </button>
              <button
                type='button'
                className='ms-btn ms-btn--ghost ms-btn--sm'
                data-testid='sele-save'
                disabled={selection.atomCount === 0}
                title={
                  selection.atomCount === 0
                    ? 'Select some atoms before saving a named selection'
                    : 'Save the current selection under a name'
                }
                aria-expanded={saveOpen}
                aria-controls={saveOpen ? 'ms-sele-save-form' : undefined}
                onClick={() => {
                  setSaveOpen((open) => !open);
                  setSaveError(null);
                }}
              >
                <BookmarkPlus size={14} aria-hidden='true' />
                Save as…
              </button>
            </div>
          </div>

          {saveOpen && (
            <form
              id='ms-sele-save-form'
              className='ms-sele__form'
              data-testid='sele-save-form'
              onSubmit={submitSave}
            >
              <label className='ms-field__label' htmlFor='ms-sele-name'>
                Selection name
              </label>
              <div className='ms-panel-form__row'>
                <input
                  id='ms-sele-name'
                  className='ms-input ms-input--sm'
                  data-testid='sele-save-name'
                  value={saveName}
                  placeholder='binding_site'
                  autoFocus
                  disabled={saving}
                  spellCheck={false}
                  autoComplete='off'
                  aria-invalid={saveError ? true : undefined}
                  onChange={(event) => {
                    setSaveName(event.target.value);
                    setSaveError(null);
                  }}
                />
                <button
                  type='submit'
                  className='ms-btn ms-btn--primary ms-btn--sm'
                  data-testid='sele-save-submit'
                  disabled={saving || selection.atomCount === 0}
                >
                  {saving ? 'Saving…' : 'Save'}
                </button>
              </div>
              {saveError && (
                <p className='ms-error-text' role='alert'>
                  {saveError}
                </p>
              )}
            </form>
          )}

          <SelectionBuilder />
        </section>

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
          width={popover.kind === 'C' ? 292 : 244}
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
          />
        </Popover>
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
}

function RowPopoverContent({
  row,
  kind,
  namedSelectionId,
  objects,
  outliner,
  results,
  onClose,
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
          icon={<Layers size={16} />}
          label='Everything'
          detail='all reps'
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
            detail={rep.hint}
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
    return (
      <div className='ms-menu'>
        <div className='ms-menu__heading'>Hide on {display}</div>
        <MenuButton
          icon={<EyeOff size={16} />}
          label='Hide everything'
          detail='all reps'
          onClick={() => {
            onClose();
            void safeCall(() => studioApi.hideEverything(row.target));
          }}
        />
        <div className='ms-menu__divider' role='separator' />
        {REP_INFO.map((rep) => {
          const active = row.activeReps.includes(rep.kind as RepKind);
          return (
            <MenuButton
              key={rep.kind}
              icon={<RepGlyph kind={rep.kind} size={16} />}
              label={rep.label}
              detail={active ? 'active' : 'not shown'}
              onClick={() => {
                onClose();
                void safeCall(() => studioApi.hideRep(row.target, rep.kind));
              }}
            />
          );
        })}
        <div className='ms-menu__divider' role='separator' />
        <MenuButton
          icon={<Tag size={16} />}
          label='Labels'
          detail='clear labels'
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
    const labelOptions: { expr: string; label: string }[] = [
      { expr: 'resn+"-"+resi', label: 'residues' },
      { expr: 'oneletter+resi', label: 'residues (oneletter)' },
      { expr: 'chain', label: 'chains' },
      { expr: 'name', label: 'atom name' },
      { expr: 'elem', label: 'element symbol' },
      { expr: 'resn', label: 'residue name' },
      { expr: 'oneletter', label: 'one letter code' },
      { expr: 'resi', label: 'residue identifier' },
      { expr: 'chain', label: 'chain identifier' },
      { expr: '"%1.2f"%(b)', label: 'b-factor' },
      { expr: '"%1.2f"%(q)', label: 'occupancy' },
    ];
    return (
      <div className='ms-menu'>
        <div className='ms-menu__heading'>Label {display}</div>
        <MenuButton
          icon={<X size={16} />}
          label='clear'
          onClick={() => {
            onClose();
            void runCommandFromUi(`label ${labelTarget}, ""`, 'gui');
          }}
        />
        <div className='ms-menu__divider' role='separator' />
        {labelOptions.map((option, index) => (
          <MenuButton
            key={`${option.label}-${index}`}
            icon={<Tag size={16} />}
            label={option.label}
            onClick={() => {
              onClose();
              void runCommandFromUi(`label ${labelTarget}, ${option.expr}`, 'gui');
            }}
          />
        ))}
      </div>
    );
  }

  // kind === 'A'
  const canRename = row.kind === 'named-selection' || row.kind === 'selection' || row.kind === 'object';
  const canDelete = row.kind !== 'all';
  const isObject = row.kind === 'object' && row.target.kind === 'object';
  const objectTarget = row.target.kind === 'object' ? row.target : null;
  const objectView = objectTarget ? objects.find((o) => o.id === objectTarget.objectId) : undefined;
  const polarExpr = isObject ? (expression ? `${expression} and organic` : null) : labelTarget;
  const canFindPolar = isObject ? Boolean(objectView?.hasLigand && polarExpr) : Boolean(expression);
  return (
    <div className='ms-menu'>
      <div className='ms-menu__heading'>Actions for {display}</div>
      <MenuButton
        icon={<ZoomIn size={16} />}
        label='Zoom'
        onClick={() => {
          onClose();
          void safeCall(() => studioApi.focusTarget(row.target));
        }}
      />
      <MenuButton
        icon={<Crosshair size={16} />}
        label='Center'
        detail='center'
        disabled={!expression}
        title={expression ? `center ${expression}` : 'No command expression for this row'}
        onClick={() => {
          onClose();
          if (expression) void runCommandFromUi(`center ${expression}`, 'gui');
        }}
      />
      {isObject && expression && (
        <MenuButton
          icon={row.visible ? <EyeOff size={16} /> : <Eye size={16} />}
          label={row.visible ? 'Disable object' : 'Enable object'}
          detail={row.visible ? 'disable' : 'enable'}
          onClick={() => {
            onClose();
            void runCommandFromUi(`${row.visible ? 'disable' : 'enable'} ${expression}`, 'gui');
          }}
        />
      )}
      <div className='ms-menu__heading'>Find</div>
      <MenuButton
        icon={<Search size={16} />}
        label='Polar contacts'
        detail='interactions'
        disabled={!canFindPolar}
        title={
          canFindPolar
            ? 'Find non-covalent interactions around the ligand / selection'
            : isObject
              ? 'This object has no ligand; select a ligand residue first'
              : 'No command expression for this row'
        }
        onClick={() => {
          onClose();
          if (polarExpr) void runCommandFromUi(`interactions ${polarExpr}, 3.5`, 'gui');
        }}
      />
      <div className='ms-menu__heading'>Modify</div>
      {canRename && <RenameForm row={row} onDone={onClose} />}
      {objectTarget && (
        <MenuButton
          icon={<Copy size={16} />}
          label='Copy object'
          detail='duplicate'
          onClick={() => {
            onClose();
            void safeCall(() => studioApi.copyObject(objectTarget.objectId));
          }}
        />
      )}
      {objectTarget && (
        <MenuButton
          icon={<Atom size={16} />}
          label='Remove hydrogens'
          detail='h_remove'
          onClick={() => {
            onClose();
            void safeCall(() => studioApi.removeHydrogens(objectTarget.objectId));
          }}
        />
      )}
      {objectTarget && (
        <MenuButton
          icon={<Atom size={16} />}
          label='Add hydrogens'
          detail='h_add'
          title='Protonate at pH 7: amino-acid templates, water, and valence rules for ligands'
          onClick={() => {
            onClose();
            void safeCall(() => studioApi.addHydrogens(objectTarget.objectId));
          }}
        />
      )}
      <div className='ms-menu__divider' role='separator' />
      <MenuButton
        icon={<Trash2 size={16} />}
        label={row.kind === 'named-selection' ? 'Delete selection' : row.kind === 'selection' ? 'Clear selection' : 'Delete'}
        danger
        disabled={!canDelete}
        title={canDelete ? undefined : 'The all row cannot be deleted'}
        onClick={() => {
          if (!canDelete) return;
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
            const confirmed =
              typeof window === 'undefined' ||
              window.confirm(`Remove ${row.label} and its representations?`);
            if (!confirmed) return;
          }
          onClose();
          void safeCall(() => studioApi.deleteTarget(row.target));
        }}
      />
    </div>
  );
}
