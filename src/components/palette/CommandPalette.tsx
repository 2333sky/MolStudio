import { useEffect, useMemo, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react';
import { Bookmark, Box, CornerDownLeft, Database, Search, SquareTerminal, X } from 'lucide-react';
import type { TargetRef } from '@/domain/types';
import type { ToolMeta } from '@/app/toolCatalog';
import { COMMAND_SPECS } from '@/app/commandCatalog';
import { MORE_CATALOG, RAIL_TOOLS, availabilityLabel } from '@/app/toolCatalog';
import { safeCall } from '@/app/actions';
import { classNames } from '@/app/format';
import { useUiStore } from '@/app/uiStore';
import { Modal } from '@/components/common/Modal';
import { Kbd } from '@astryxdesign/core/Kbd';
import { studioApi, useStudio } from '@/stores/studioStore';
import './CommandPalette.css';

const PDB_EXAMPLES = ['1hsg', '1ubq', '4hhb', '2ptc'] as const;
const PDB_EXAMPLE_DETAIL: Record<(typeof PDB_EXAMPLES)[number], string> = {
  '1hsg': 'HIV-1 protease in complex with an inhibitor',
  '1ubq': 'Ubiquitin · compact single-chain protein',
  '4hhb': 'Human deoxyhemoglobin · four chains',
  '2ptc': 'Trypsin–BPTI protein–protein complex',
};

interface PaletteItem {
  key: string;
  group: string;
  title: string;
  detail: string;
  hint?: string;
  /** Native tooltip (the full description when `detail` carries the format). */
  summary?: string;
  /** Render `detail` as code (command input formats). */
  monoDetail?: boolean;
  /** Small non-interactive stage tag (`EXT` / `P1`) shown before the hint. */
  tag?: string;
  icon: ReactNode;
  disabled?: boolean;
  run: () => void;
}

function optionDomId(key: string): string {
  return `ms-palette-opt-${key.replace(/[^a-zA-Z0-9_-]/g, '-')}`;
}

function fetchPdb(pdbId: string): void {
  void safeCall(async () => {
    const outcome = await studioApi.fetchStructure(pdbId);
    if (outcome.status === 'error') {
      useUiStore
        .getState()
        .pushNotice(outcome.message || `Could not fetch ${pdbId} from RCSB`, 'error');
    }
  });
}

function openToolFromPalette(meta: ToolMeta): void {
  const state = useStudio.getState();
  if (meta.action === 'sequence') {
    studioApi.setSequenceVisible(!state.sequenceVisible);
    return;
  }
  if (meta.action === 'more') {
    studioApi.openToolPanel('more');
    return;
  }
  if (meta.action === 'tool') {
    if (state.activeTool === 'measure' && state.measurePicks.length > 0) studioApi.cancelMeasure();
    if (meta.toolId === 'pick') {
      studioApi.setActiveTool('pick');
      studioApi.openToolPanel('pick');
      return;
    }
    if (meta.toolId === 'measure') {
      studioApi.setActiveTool('measure');
      studioApi.openToolPanel(null);
      return;
    }
    if (state.activeTool) studioApi.setActiveTool(null);
    studioApi.openToolPanel(meta.toolId ?? null);
    return;
  }
  if (state.activeTool === 'measure' && state.measurePicks.length > 0) studioApi.cancelMeasure();
  if (state.activeTool) studioApi.setActiveTool(null);
  studioApi.openToolPanel(meta.toolId ?? null);
}

function PaletteDialog() {
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const objects = useStudio((s) => s.objects);
  const namedSelections = useStudio((s) => s.namedSelections);

  const close = () => useUiStore.getState().setPaletteOpen(false);

  const select = (item: PaletteItem) => {
    if (item.disabled) return;
    close();
    item.run();
  };

  const items = useMemo<PaletteItem[]>(() => {
    const raw = query.trim();
    const q = raw.toLowerCase();
    const result: PaletteItem[] = [];

    // PDB structures ------------------------------------------------------
    // A query that is exactly a command name (e.g. "deselect") is treated
    // as that command, not as a 4-letter PDB lookup that fires a fetch.
    const exactCommand = COMMAND_SPECS.some((spec) => spec.name.toLowerCase() === q);
    if (raw && /^[a-z0-9]{2,12}$/i.test(raw) && !exactCommand) {
      const pdbId = raw.toUpperCase();
      result.push({
        key: `pdb-fetch-${pdbId}`,
        group: 'PDB structures',
        title: `Fetch ${pdbId} from RCSB`,
        detail: 'Fetch from RCSB · network',
        icon: <Database size={15} strokeWidth={1.75} />,
        run: () => fetchPdb(pdbId),
      });
    }
    for (const id of PDB_EXAMPLES) {
      if (!q || id.includes(q)) {
        if (raw && id.toUpperCase() === raw.toUpperCase()) continue;
        result.push({
          key: `pdb-${id}`,
          group: 'PDB structures',
          title: id.toUpperCase(),
          detail: PDB_EXAMPLE_DETAIL[id],
          icon: <Database size={15} strokeWidth={1.75} />,
          run: () => fetchPdb(id.toUpperCase()),
        });
      }
    }

    // Objects -------------------------------------------------------------
    for (const obj of objects) {
      if (q && !obj.name.toLowerCase().includes(q) && !obj.id.toLowerCase().includes(q)) continue;
      result.push({
        key: `obj-${obj.id}`,
        group: 'Objects',
        title: obj.name,
        detail: `${obj.format.toUpperCase()} · ${obj.residueCount} res · ${obj.atomCount.toLocaleString()} atoms`,
        hint: 'focus',
        icon: <Box size={15} strokeWidth={1.75} />,
        run: () => {
          void safeCall(() => studioApi.focusTarget({ kind: 'object', objectId: obj.id }));
        },
      });
    }

    // Tools ---------------------------------------------------------------
    const toolSource = q ? MORE_CATALOG : RAIL_TOOLS;
    for (const meta of toolSource) {
      if (q) {
        const haystack = [meta.label, meta.hint, meta.description, meta.phase, ...(meta.keywords ?? [])]
          .join(' ')
          .toLowerCase();
        if (!haystack.includes(q)) continue;
      }
      const Icon = meta.icon;
      const unavailable = meta.availability === 'unimplemented';
      result.push({
        key: `tool-${meta.id}`,
        group: 'Tools',
        title: meta.label,
        detail: meta.description || meta.hint,
        // availabilityLabel already carries the phase for unavailable tools
        // ("P2 · not implemented"); available rows need no badge at all.
        hint: unavailable ? availabilityLabel(meta) : undefined,
        icon: <Icon size={15} strokeWidth={1.75} />,
        disabled: unavailable,
        run: () => openToolFromPalette(meta),
      });
    }

    // Named selections ----------------------------------------------------
    for (const selection of namedSelections) {
      if (q && !selection.name.toLowerCase().includes(q)) continue;
      const target: TargetRef = { kind: 'named-selection', selectionId: selection.id };
      result.push({
        key: `sel-${selection.id}`,
        group: 'Selections',
        title: `(${selection.name})`,
        detail: `${selection.residueCount} res · ${selection.atomCount.toLocaleString()} atoms`,
        hint: 'select',
        icon: <Bookmark size={15} strokeWidth={1.75} />,
        run: () => {
          void safeCall(() => studioApi.selectTarget(target));
        },
      });
    }

    // Commands (fill the PyMOL> bar; never auto-execute) -------------------
    if (q) {
      const matching = COMMAND_SPECS.filter(
        (spec) =>
          spec.name.includes(q) ||
          spec.summary.toLowerCase().includes(q) ||
          spec.syntax.toLowerCase().includes(q),
      )
        .sort((a, b) => Number(a.stage !== 'P0') - Number(b.stage !== 'P0'))
        .slice(0, 8);
      for (const spec of matching) {
        result.push({
          key: `cmd-${spec.name}`,
          group: 'Commands',
          title: spec.name,
          // The row carries the exact input format; the summary stays in the tooltip.
          detail: spec.syntax,
          summary: `${spec.summary} · e.g. ${spec.example}`,
          monoDetail: true,
          tag: spec.unsupported || spec.stage === 'P0' ? undefined : spec.stage,
          hint: spec.unsupported ? 'not available' : undefined,
          icon: <SquareTerminal size={15} strokeWidth={1.75} />,
          run: () => {
            useUiStore.getState().loadCommand(`${spec.name}${spec.args.length > 0 ? ' ' : ''}`);
          },
        });
      }
    }

    return result;
  }, [query, objects, namedSelections]);

  const enabled = useMemo(() => items.filter((item) => !item.disabled), [items]);
  const clampedIndex = Math.min(activeIndex, Math.max(0, enabled.length - 1));
  const activeKey = enabled[clampedIndex]?.key ?? null;

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  useEffect(() => {
    if (activeIndex > enabled.length - 1) setActiveIndex(Math.max(0, enabled.length - 1));
  }, [activeIndex, enabled.length]);

  useEffect(() => {
    if (!activeKey) return;
    document.getElementById(optionDomId(activeKey))?.scrollIntoView({ block: 'nearest' });
  }, [activeKey]);

  const onInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown' && enabled.length > 0) {
      event.preventDefault();
      setActiveIndex((index) => (index + 1) % enabled.length);
    } else if (event.key === 'ArrowUp' && enabled.length > 0) {
      event.preventDefault();
      setActiveIndex((index) => (index - 1 + enabled.length) % enabled.length);
    } else if (event.key === 'Home' && enabled.length > 0) {
      event.preventDefault();
      setActiveIndex(0);
    } else if (event.key === 'End' && enabled.length > 0) {
      event.preventDefault();
      setActiveIndex(enabled.length - 1);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const active = enabled[clampedIndex];
      if (active) select(active);
    }
  };

  const rows: ReactNode[] = [];
  let lastGroup = '';
  for (const item of items) {
    if (item.group !== lastGroup) {
      lastGroup = item.group;
      rows.push(
        <div key={`group-${item.group}`} className="ms-palette__group" role="presentation">
          <span>{item.group}</span>
          {item.group === 'Commands' && (
            <span className="ms-palette__group-hint">Enter fills PyMOL&gt;</span>
          )}
        </div>,
      );
    }
    const isActive = item.key === activeKey;
    const enabledIndex = enabled.findIndex((entry) => entry.key === item.key);
    rows.push(
      <button
        key={item.key}
        id={optionDomId(item.key)}
        type="button"
        role="option"
        aria-selected={isActive}
        aria-disabled={item.disabled || undefined}
        disabled={item.disabled}
        title={item.summary}
        className={classNames('ms-palette__opt', isActive && 'is-active')}
        onMouseEnter={() => {
          if (!item.disabled && enabledIndex >= 0) setActiveIndex(enabledIndex);
        }}
        onClick={() => select(item)}
      >
        <span className="ms-palette__opt-icon" aria-hidden="true">
          {item.icon}
        </span>
        <span className="ms-palette__opt-text">
          <span className="ms-palette__opt-title">{item.title}</span>
          <span
            className={classNames(
              'ms-palette__opt-detail',
              item.monoDetail && 'ms-palette__opt-detail--mono',
            )}
          >
            {item.detail}
          </span>
        </span>
        {item.tag ? (
          <span className="ms-palette__opt-tag" aria-hidden="true">{item.tag}</span>
        ) : null}
        {item.hint ? <span className="ms-palette__opt-hint">{item.hint}</span> : null}
        {isActive ? (
          <CornerDownLeft size={14} strokeWidth={1.75} className="ms-palette__opt-enter" aria-hidden="true" />
        ) : null}
      </button>,
    );
  }

  return (
    <Modal
      title="Search MolStudio"
      onClose={close}
      width={620}
      className="ms-palette-modal"
      hideHeader
    >
      <div className="ms-palette" data-testid="command-palette">
        <div className="ms-palette__search">
          <Search size={16} strokeWidth={1.75} aria-hidden="true" />
          <input
            className="ms-input ms-palette__input"
            data-autofocus
            type="text"
            role="combobox"
            aria-expanded="true"
            aria-controls="ms-palette-list"
            aria-autocomplete="list"
            aria-activedescendant={activeKey ? optionDomId(activeKey) : undefined}
            aria-label="Search MolStudio"
            placeholder="Search structures, tools, commands"
            value={query}
            spellCheck={false}
            autoComplete="off"
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={onInputKeyDown}
          />
          <button
            type="button"
            className="ms-icon-btn ms-icon-btn--sm ms-palette__close"
            aria-label="Close search"
            title="Close search (Esc)"
            onClick={close}
          >
            <X size={15} strokeWidth={1.75} />
          </button>
        </div>

        {items.length === 0 ? (
          <div className="ms-palette__empty">
            No matches. Try a PDB ID like <span className="ms-mono">1hsg</span>, a tool, or a command.
          </div>
        ) : (
          <div
            id="ms-palette-list"
            className="ms-palette__list"
            role="listbox"
            aria-label="Search results"
          >
            {rows}
          </div>
        )}

        <div className="ms-palette__footer">
          <span className="ms-palette__footer-hint">
            <Kbd keys="up" className="ms-palette__kbd" />
            <Kbd keys="down" className="ms-palette__kbd" />
            <span>navigate</span>
          </span>
          <span className="ms-palette__footer-hint">
            <Kbd keys="enter" className="ms-palette__kbd" />
            <span>open</span>
          </span>
          <span className="ms-palette__footer-hint">
            <Kbd keys="esc" className="ms-palette__kbd" />
            <span>close</span>
          </span>
        </div>
      </div>
    </Modal>
  );
}

/** ⌘K / Ctrl+K palette. Mounted once in App; renders nothing while closed. */
export function CommandPalette() {
  const open = useUiStore((s) => s.paletteOpen);
  if (!open) return null;
  return <PaletteDialog />;
}
