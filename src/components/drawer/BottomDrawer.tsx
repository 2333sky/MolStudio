import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from 'react';
import {
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Crosshair,
  Download,
  FileText,
  Play,
  Plus,
  Table2,
  Terminal,
  Trash2,
  TriangleAlert,
} from 'lucide-react';
import type { AnalysisResultView, CommandOutcomeView, ConsoleEntry, DrawerTab } from '@/domain/types';
import { studioApi, useStudio } from '@/stores/studioStore';
import { copyText, safeCall } from '@/app/actions';
import { downloadText, readFileText } from '@/app/fileIo';
import { classNames, formatClock } from '@/app/format';
import { useUiStore } from '@/app/uiStore';

const TABS: ReadonlyArray<{ id: DrawerTab; label: string; icon: typeof Terminal }> = [
  { id: 'console', label: 'Console', icon: Terminal },
  { id: 'results', label: 'Results', icon: Table2 },
  { id: 'script', label: 'Script', icon: FileText },
];

const RESULT_STATUS: Record<
  AnalysisResultView['status'],
  { label: string; tone: 'success' | 'warning' | 'danger' | 'accent' | 'muted' }
> = {
  ready: { label: 'Ready', tone: 'success' },
  stale: { label: 'Stale', tone: 'warning' },
  running: { label: 'Running', tone: 'accent' },
  error: { label: 'Error', tone: 'danger' },
  cancelled: { label: 'Cancelled', tone: 'muted' },
};

function statusBadgeClass(status: AnalysisResultView['status']): string {
  const tone = RESULT_STATUS[status].tone;
  if (tone === 'muted') return 'ms-badge';
  return `ms-badge ms-badge--${tone}`;
}

function ConsoleEntryRow({ entry }: { entry: ConsoleEntry }) {
  return (
    <li className={classNames('ms-console__entry', `is-${entry.kind}`)} data-entry-kind={entry.kind}>
      <span className='ms-console__time'>{formatClock(entry.timestamp)}</span>
      <span className='ms-console__caret' aria-hidden='true'>
        {entry.kind === 'command' ? '›' : entry.kind === 'error' ? '!' : entry.kind === 'output' ? '·' : 'i'}
      </span>
      <span className='ms-console__text'>
        {entry.text}
        {entry.compatibility && (
          <span
            className='ms-badge ms-console__compat'
            data-compat={entry.compatibility}
            title='Command compatibility level'
          >
            {entry.compatibility}
          </span>
        )}
      </span>
    </li>
  );
}

function ConsoleTab({ entries }: { entries: ConsoleEntry[] }) {
  const listRef = useRef<HTMLOListElement>(null);
  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [entries.length]);

  if (entries.length === 0) {
    return (
      <div className='ms-drawer__empty'>
        <Terminal size={18} />
        <p className='ms-drawer__empty-title'>Console is empty</p>
        <p className='ms-drawer__empty-hint'>
          Commands, outputs and compatibility labels appear here. Errors never enter the Script.
        </p>
      </div>
    );
  }

  return (
    <ol className='ms-console' ref={listRef} data-testid='console-list'>
      {entries.map((entry) => (
        <ConsoleEntryRow key={entry.id} entry={entry} />
      ))}
    </ol>
  );
}

function ResultsTab({
  results,
  activeResultId,
}: {
  results: AnalysisResultView[];
  activeResultId: string | null;
}) {
  const active = results.find((r) => r.id === activeResultId) ?? results[0];
  if (!active) {
    return (
      <div className='ms-drawer__empty'>
        <Table2 size={18} />
        <p className='ms-drawer__empty-title'>No results yet</p>
        <p className='ms-drawer__empty-hint'>
          Run Pocket, Measure (or another analysis tool) — rows land here with focus, selection and export actions.
        </p>
      </div>
    );
  }

  const status = RESULT_STATUS[active.status];

  return (
    <div className='ms-results' data-testid='results-panel'>
      <div className='ms-results__header'>
        <div className='ms-results__lead'>
          {results.length > 1 && (
            <div className='ms-results__tabs' role='tablist' aria-label='Analysis results'>
              {results.map((result) => (
                <button
                  key={result.id}
                  type='button'
                  role='tab'
                  aria-selected={result.id === active.id}
                  className={classNames('ms-results__tab', result.id === active.id && 'is-active')}
                  title={result.title}
                  onClick={() => studioApi.setActiveResult(result.id)}
                >
                  {result.title}
                </button>
              ))}
            </div>
          )}
          <div className='ms-results__titles'>
            <span className='ms-results__title'>{active.title}</span>
            {active.subtitle && <span className='ms-results__subtitle'>{active.subtitle}</span>}
          </div>
          <span className={statusBadgeClass(active.status)} title='Result freshness'>
            {status.label}
          </span>
        </div>
        <div className='ms-results__actions'>
          <button
            type='button'
            className='ms-btn ms-btn--ghost ms-btn--sm'
            disabled={!active.canExportCsv || active.rows.length === 0}
            title={active.canExportCsv ? 'Download CSV of this table' : 'CSV export is unavailable for this result'}
            onClick={() => studioApi.exportResultCsv(active.id)}
          >
            <Download size={16} />
            CSV
          </button>
          <button
            type='button'
            className='ms-btn ms-btn--ghost ms-btn--sm'
            disabled={!active.canSaveSelection}
            title={
              active.canSaveSelection
                ? 'Save this result as a named selection'
                : 'This result has no selection target to save'
            }
            onClick={() => void safeCall(() => studioApi.saveResultSelection(active.id))}
          >
            Save as selection
          </button>
          <button
            type='button'
            className='ms-btn ms-btn--ghost ms-btn--sm'
            disabled={!active.canShowSticks}
            title={
              active.canShowSticks
                ? 'Show sticks for the result target'
                : 'This result has no structure target to show'
            }
            onClick={() => void safeCall(() => studioApi.showResultSticks(active.id))}
          >
            Show sticks
          </button>
          <button
            type='button'
            className='ms-btn ms-btn--ghost ms-btn--sm'
            title='Delete this result (its overlay is kept unless removed separately)'
            onClick={() => void safeCall(() => studioApi.deleteResult(active.id))}
          >
            <Trash2 size={16} />
            Delete
          </button>
        </div>
      </div>

      {active.status === 'stale' && (
        <p className='ms-results__banner'>
          <TriangleAlert size={16} />
          Structure or selection changed after this analysis ran. Re-run the tool to refresh.
        </p>
      )}
      {active.warnings.length > 0 && (
        <ul className='ms-results__warnings'>
          {active.warnings.map((warning, index) => (
            <li key={index}>
              <TriangleAlert size={16} />
              {warning}
            </li>
          ))}
        </ul>
      )}

      {active.rows.length === 0 ? (
        <div className='ms-drawer__empty ms-drawer__empty--compact'>
          <p className='ms-drawer__empty-title'>No rows to show</p>
          <p className='ms-drawer__empty-hint'>The analysis finished without any matches for its thresholds.</p>
        </div>
      ) : (
        <div className='ms-results__table-wrap'>
          <table className='ms-results__table'>
            <thead>
              <tr>
                {active.columns.map((col) => (
                  <th key={col.key} className={col.align === 'right' ? 'is-right' : undefined}>
                    {col.label}
                  </th>
                ))}
                <th className='is-actions'>Actions</th>
              </tr>
            </thead>
            <tbody>
              {active.rows.map((row) => (
                <tr
                  key={row.id}
                  tabIndex={0}
                  className='ms-results__row'
                  onMouseEnter={() => studioApi.highlightResultRow(active.id, row.id)}
                  onMouseLeave={() => studioApi.highlightResultRow(active.id, null)}
                  onFocus={() => studioApi.highlightResultRow(active.id, row.id)}
                  onBlur={() => studioApi.highlightResultRow(active.id, null)}
                  onClick={() => void safeCall(() => studioApi.focusResultRow(active.id, row.id))}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      void safeCall(() => studioApi.focusResultRow(active.id, row.id));
                    }
                  }}
                  aria-label={`Focus row ${row.values[active.columns[0]?.key] ?? row.id}`}
                >
                  {active.columns.map((col) => (
                    <td key={col.key} className={col.align === 'right' ? 'is-right' : undefined}>
                      {String(row.values[col.key] ?? '—')}
                    </td>
                  ))}
                  <td className='is-actions'>
                    <div className='ms-results__row-actions'>
                      <button
                        type='button'
                        className='ms-btn ms-btn--ghost ms-btn--sm'
                        title='Focus this row in 3D'
                        onClick={(e) => {
                          e.stopPropagation();
                          void safeCall(() => studioApi.focusResultRow(active.id, row.id));
                        }}
                      >
                        <Crosshair size={16} />
                        Focus
                      </button>
                      <button
                        type='button'
                        className='ms-btn ms-btn--ghost ms-btn--sm'
                        title='Add this row to the current selection'
                        onClick={(e) => {
                          e.stopPropagation();
                          void safeCall(() => studioApi.addResultRowToSelection(active.id, row.id));
                        }}
                      >
                        <Plus size={16} />
                        Sele
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function ScriptTab({ lines }: { lines: string[] }) {
  const [copied, setCopied] = useState(false);
  const [importing, setImporting] = useState(false);
  const [atomicImport, setAtomicImport] = useState(false);
  const [scriptText, setScriptText] = useState('');
  const [running, setRunning] = useState(false);
  const [outcomes, setOutcomes] = useState<CommandOutcomeView[]>([]);
  const fileRef = useRef<HTMLInputElement | null>(null);

  const onCopy = async () => {
    const ok = await copyText(lines.join('\n'));
    if (ok) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    }
  };

  const onExportPml = () => {
    downloadText('molstudio-session.pml', studioApi.exportPml(), 'text/x-pymol;charset=utf-8');
    useUiStore.getState().pushNotice('Exported session PML.', 'info');
  };

  const onExportLog = () => {
    downloadText('molstudio-events.json', studioApi.exportEventLog(), 'application/json;charset=utf-8');
    useUiStore.getState().pushNotice('Exported JSON event log.', 'info');
  };

  const onRunScript = async () => {
    if (!scriptText.trim() || running) return;
    setRunning(true);
    try {
      const result = await studioApi.executeScript(scriptText, { atomic: atomicImport });
      setOutcomes(result);
      const failure = result.find((outcome) => outcome.status === 'error');
      if (failure) {
        const where = failure.line !== undefined ? `line ${failure.line}: ` : '';
        const tail = atomicImport ? ' (batch rolled back)' : ' (earlier lines committed)';
        useUiStore.getState().pushNotice(`Script: ${where}${failure.message}${tail}`, 'error');
      }
    } catch (error) {
      useUiStore.getState().pushNotice(error instanceof Error ? error.message : String(error), 'error');
    } finally {
      setRunning(false);
    }
  };

  const onImportFile = async (file: File | undefined) => {
    if (!file) return;
    setImporting(true);
    try {
      const text = await readFileText(file);
      const outcomes = await studioApi.importPml(text, { atomic: atomicImport });
      const errors = outcomes.filter((outcome) => outcome.status === 'error');
      if (errors.length > 0) {
        const first = errors[0];
        const where = first.line !== undefined ? `line ${first.line}: ` : '';
        const failedIndex = outcomes.indexOf(first);
        const committed = outcomes
          .slice(0, failedIndex < 0 ? 0 : failedIndex)
          .filter((outcome) => outcome.status === 'ok' || outcome.status === 'noop').length;
        const tail = atomicImport
          ? ' (batch rolled back)'
          : committed > 0
            ? ` (${committed} earlier command${committed === 1 ? '' : 's'} committed)`
            : '';
        useUiStore.getState().pushNotice(`PML import: ${where}${first.message}${tail}`, 'error');
      } else {
        useUiStore
          .getState()
          .pushNotice(`Imported ${outcomes.length} PML command${outcomes.length === 1 ? '' : 's'}.`, 'info');
      }
    } catch (error) {
      useUiStore
        .getState()
        .pushNotice(error instanceof Error ? error.message : String(error), 'error');
    } finally {
      setImporting(false);
    }
  };

  return (
    <div className='ms-script' data-testid='script-panel'>
      <div className='ms-script__header'>
        <span className='ms-script__hint'>
          Session PML — GUI actions and executed commands are recorded here. Failed commands stay in Console.
        </span>
        <div className='ms-script__actions'>
          <button
            type='button'
            className='ms-btn ms-btn--ghost ms-btn--sm'
            disabled={lines.length === 0}
            title='Copy all script lines'
            onClick={() => void onCopy()}
          >
            <Copy size={16} />
            {copied ? 'Copied' : 'Copy'}
          </button>
          <button
            type='button'
            className='ms-btn ms-btn--ghost ms-btn--sm'
            disabled={lines.length === 0}
            title='Download the session as PML'
            onClick={onExportPml}
          >
            <Download size={16} />
            PML
          </button>
          <label
            className='ms-script__atomic'
            title='When checked, any failing line rolls back the whole imported or run batch (no partial commit).'
          >
            <input
              type='checkbox'
              aria-label='Atomic rollback'
              checked={atomicImport}
              onChange={(event) => setAtomicImport(event.target.checked)}
            />
            <span className='ms-script__atomic-control' aria-hidden='true'>
              <Check size={12} strokeWidth={2.4} />
            </span>
            <span>Atomic</span>
          </label>
          <button
            type='button'
            className='ms-btn ms-btn--ghost ms-btn--sm'
            disabled={importing}
            title='Import a whitelisted PML file (no Python, nested scripts, filesystem or network commands)'
            onClick={() => fileRef.current?.click()}
          >
            <Plus size={16} />
            Import
          </button>
          <button
            type='button'
            className='ms-btn ms-btn--ghost ms-btn--sm'
            title='Download the JSON command event log (includes approximate/extension events and omitted commands)'
            onClick={onExportLog}
          >
            <FileText size={16} />
            Log
          </button>
          <input
            ref={fileRef}
            type='file'
            accept='.pml,.txt,text/plain'
            className='ms-sr-only'
            aria-label='Import PML file'
            tabIndex={-1}
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = '';
              void onImportFile(file);
            }}
          />
        </div>
      </div>
      <div className='ms-script__runner'>
        <textarea
          className='ms-script__input'
          data-testid='script-input'
          aria-label='Script editor'
          placeholder={'Paste or type a multi-line PyMOL/PML script, e.g.\nselect site, chain A\nshow sticks, site'}
          rows={3}
          spellCheck={false}
          value={scriptText}
          onChange={(event) => setScriptText(event.target.value)}
        />
        <div className='ms-script__runbar'>
          <button
            type='button'
            className='ms-btn ms-btn--primary ms-btn--sm'
            disabled={!scriptText.trim() || running}
            title={
              running
                ? 'Script is running…'
                : !scriptText.trim()
                  ? 'Type or import a script first'
                  : 'Run every line in order; stops at the first error and reports the line/column.'
            }
            onClick={() => void onRunScript()}
          >
            <Play size={14} />
            {running ? 'Running…' : 'Run script'}
          </button>
          <span className='ms-script__hint'>
            Default stops on the first error; earlier committed lines are reported. Atomic rolls the whole batch back.
          </span>
        </div>
        {outcomes.length > 0 && (
          <div className='ms-script__outcomes' data-testid='script-results' role='status'>
            {outcomes.map((outcome) => {
              const rolledBack =
                atomicImport &&
                outcome.status !== 'error' &&
                outcomes.some((entry) => entry.status === 'error');
              const shownStatus = rolledBack ? 'rolled-back' : outcome.status;
              return (
                <div
                  key={outcome.id}
                  className={classNames('ms-script__outcome', `is-${shownStatus}`)}
                  data-status={shownStatus}
                  data-line={outcome.line}
                >
                  <span className='ms-script__outcome-line'>
                    {outcome.line !== undefined
                      ? `line ${outcome.line}${outcome.column !== undefined ? `:${outcome.column}` : ''}`
                      : '—'}
                  </span>
                  <span className='ms-script__outcome-status'>
                    {rolledBack ? 'rolled back' : outcome.status}
                  </span>
                  <span className='ms-script__outcome-msg'>{outcome.message || 'ok'}</span>
                </div>
              );
            })}
          </div>
        )}
      </div>
      {lines.length === 0 ? (
        <div className='ms-drawer__empty'>
          <FileText size={18} />
          <p className='ms-drawer__empty-title'>Script is empty</p>
          <p className='ms-drawer__empty-hint'>
            Run a recipe or execute commands — committed PML lines appear here for copy/edit.
          </p>
        </div>
      ) : (
        <pre className='ms-script__pre'>{lines.join('\n')}</pre>
      )}
    </div>
  );
}

export function BottomDrawer() {
  const { setDrawerHeight } = useUiStore.getState();
  const drawer = useStudio((s) => s.drawer);
  const results = useStudio((s) => s.results);
  const activeResultId = useStudio((s) => s.activeResultId);
  const consoleLog = useStudio((s) => s.consoleLog);
  const scriptLines = useStudio((s) => s.scriptLines);
  const drawerHeight = useUiStore((s) => s.drawerHeight);
  const dragRef = useRef<{ startY: number; startHeight: number } | null>(null);

  const onResizePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !drawer.open) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = { startY: event.clientY, startHeight: drawerHeight };
  };

  const onResizePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    setDrawerHeight(drag.startHeight + (drag.startY - event.clientY));
  };

  const endResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    dragRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const onResizeKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!drawer.open) return;
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      setDrawerHeight(drawerHeight + 24);
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      setDrawerHeight(drawerHeight - 24);
    }
  };

  const resultsCount = results.length;
  const tabLabel = (tab: (typeof TABS)[number]): string =>
    tab.id === 'results' ? `${tab.label}${resultsCount > 0 ? ` (${resultsCount})` : ''}` : tab.label;

  return (
    <section
      className={classNames('ms-drawer', drawer.open && 'is-open')}
      style={{ height: drawer.open ? drawerHeight : undefined }}
      data-testid='drawer'
      data-open={drawer.open ? 'true' : 'false'}
      data-tab={drawer.tab}
      aria-label='Console, results and script'
    >
      {drawer.open && (
        <div
          className='ms-drawer__resizer'
          role='separator'
          aria-orientation='horizontal'
          aria-label='Resize drawer'
          aria-valuemin={120}
          aria-valuemax={560}
          aria-valuenow={drawerHeight}
          tabIndex={0}
          onPointerDown={onResizePointerDown}
          onPointerMove={onResizePointerMove}
          onPointerUp={endResize}
          onPointerCancel={endResize}
          onKeyDown={onResizeKeyDown}
          title='Drag to resize the drawer'
        />
      )}
      <div className='ms-drawer__bar'>
        <div className='ms-drawer__tabs' role='tablist' aria-label='Drawer tabs'>
          {TABS.map((tab) => {
            const Icon = tab.icon;
            const selected = drawer.open && drawer.tab === tab.id;
            return (
              <button
                key={tab.id}
                type='button'
                role='tab'
                aria-selected={selected}
                className={classNames('ms-drawer__tab', selected && 'is-active')}
                data-testid={`drawer-tab-${tab.id}`}
                onClick={() => studioApi.setDrawer(true, tab.id)}
              >
                <Icon size={16} />
                <span>{tabLabel(tab)}</span>
              </button>
            );
          })}
        </div>
        <span className='ms-drawer__spacer' />
        {drawer.open && drawer.tab === 'results' && activeResultId && (
          <span className='ms-drawer__meta'>active result</span>
        )}
        <button
          type='button'
          className='ms-icon-btn ms-icon-btn--sm'
          aria-label={drawer.open ? 'Collapse drawer' : 'Expand drawer'}
          aria-expanded={drawer.open}
          title={drawer.open ? 'Collapse drawer' : 'Expand drawer'}
          onClick={() => studioApi.setDrawer(!drawer.open, drawer.tab)}
        >
          {drawer.open ? <ChevronDown size={16} /> : <ChevronUp size={16} />}
        </button>
      </div>

      {drawer.open && (
        <div className='ms-drawer__content'>
          {drawer.tab === 'console' && <ConsoleTab entries={consoleLog} />}
          {drawer.tab === 'results' && <ResultsTab results={results} activeResultId={activeResultId} />}
          {drawer.tab === 'script' && <ScriptTab lines={scriptLines} />}
        </div>
      )}
    </section>
  );
}
