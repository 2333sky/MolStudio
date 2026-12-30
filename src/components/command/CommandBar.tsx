import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, FocusEvent, KeyboardEvent as ReactKeyboardEvent } from 'react';
import { CircleAlert, CircleHelp, History, Play, Search, X } from 'lucide-react';
import {
  applyCompletion,
  COMMAND_SPECS,
  describeCommand,
  getCatalogSpec,
  getCompletions,
  type CommandSpecEntry,
  type CompletionItem,
} from '@/app/commandCatalog';
import { classNames } from '@/app/format';
import { useUiStore } from '@/app/uiStore';
import { Popover } from '@/components/common/Popover';
import { studioApi, useStudio } from '@/stores/studioStore';

const STAGE_ORDER: Record<CommandSpecEntry['stage'], number> = { P0: 0, EXT: 1, P1: 2 };

/** Secondary text of a candidate row: its label when it differs, then its detail. */
function completionMeta(item: CompletionItem): string {
  return [item.label !== item.value ? item.label : '', item.detail ?? '']
    .filter((part) => part.length > 0)
    .join(' · ');
}

/** Compact cheat-sheet: every command with its exact format and one example. */
function CommandReferencePanel({ onPick }: { onPick: (line: string) => void }) {
  const [query, setQuery] = useState('');
  const specs = useMemo(() => {
    const q = query.trim().toLowerCase();
    return COMMAND_SPECS.filter(
      (spec) =>
        !q ||
        spec.name.includes(q) ||
        spec.syntax.toLowerCase().includes(q) ||
        spec.summary.toLowerCase().includes(q),
    )
      .slice()
      .sort((a, b) => STAGE_ORDER[a.stage] - STAGE_ORDER[b.stage] || a.name.localeCompare(b.name));
  }, [query]);

  return (
    <div className='ms-cmdref' data-testid='command-reference'>
      <div className='ms-cmdref__search-wrap'>
        <Search size={13} strokeWidth={1.75} aria-hidden='true' />
        <input
          type='search'
          className='ms-input ms-input--sm ms-cmdref__search'
          placeholder='Filter commands'
          aria-label='Filter commands'
          value={query}
          data-autofocus
          onChange={(e) => setQuery(e.target.value)}
        />
        <span className='ms-cmdref__count' aria-hidden='true'>{specs.length}</span>
      </div>
      {specs.length === 0 ? (
        <p className='ms-cmdref__empty'>No matching commands.</p>
      ) : (
        <ul className='ms-cmdref__list'>
          {specs.map((spec) => (
            <li key={spec.name} className='ms-cmdref__row'>
              <button
                type='button'
                className='ms-cmdref__item'
                title={spec.summary}
                onClick={() => onPick(`${spec.name}${spec.args.length > 0 ? ' ' : ''}`)}
              >
                <span className='ms-cmdref__syntax'>{spec.syntax}</span>
                {spec.unsupported ? (
                  <span className='ms-cmdref__tag ms-cmdref__tag--muted'>unsupported</span>
                ) : spec.stage !== 'P0' ? (
                  <span className='ms-cmdref__tag'>{spec.stage === 'EXT' ? 'EXT' : 'P1'}</span>
                ) : null}
              </button>
              <button
                type='button'
                className='ms-cmdref__example'
                title={`Fill input with: ${spec.example}`}
                aria-label={`Fill example: ${spec.example}`}
                onClick={() => onPick(spec.example)}
              >
                <span aria-hidden='true'>e.g.</span> {spec.example}
              </button>
            </li>
          ))}
        </ul>
      )}
      <p className='ms-cmdref__hint'>Click fills the input; Enter in PyMOL&gt; runs it.</p>
    </div>
  );
}

function HistoryPanel({
  history,
  onPick,
}: {
  history: string[];
  onPick: (line: string) => void;
}) {
  const [query, setQuery] = useState('');
  const items = useMemo(() => {
    const q = query.trim().toLowerCase();
    const reversed = [...history].reverse();
    return q ? reversed.filter((line) => line.toLowerCase().includes(q)) : reversed;
  }, [history, query]);

  return (
    <div className='ms-history' data-testid='command-history'>
      <div className='ms-history__search-wrap'>
        <Search size={13} strokeWidth={1.75} aria-hidden='true' />
        <input
          type='search'
          className='ms-input ms-input--sm ms-history__search'
          placeholder='Filter history'
          aria-label='Search command history'
          value={query}
          data-autofocus
          onChange={(e) => setQuery(e.target.value)}
        />
      </div>
      {items.length === 0 ? (
        <p className='ms-history__empty'>
          {history.length === 0 ? 'No commands executed yet.' : 'No history entries match.'}
        </p>
      ) : (
        <ul className='ms-history__list'>
          {items.map((line, index) => (
            <li key={`${line}-${index}`}>
              <button
                type='button'
                className='ms-history__item'
                title='Fill the input (does not execute)'
                onClick={() => onPick(line)}
              >
                {line}
              </button>
            </li>
          ))}
        </ul>
      )}
      <p className='ms-history__hint'>Click fills the input without running</p>
    </div>
  );
}

export function CommandBar() {
  const state = useStudio();
  const { loadCommand, setCommandDraft, setInlineError } = useUiStore.getState();
  const draft = useUiStore((s) => s.commandDraft);
  const inlineError = useUiStore((s) => s.inlineError);
  const commandFocusToken = useUiStore((s) => s.commandFocusToken);
  const inputRef = useRef<HTMLInputElement>(null);
  const fieldRef = useRef<HTMLDivElement>(null);
  const [fieldLeft, setFieldLeft] = useState(64);
  const historyBtnRef = useRef<HTMLButtonElement>(null);
  const referenceBtnRef = useRef<HTMLButtonElement>(null);
  const [cursor, setCursor] = useState(draft.length);
  const [open, setOpen] = useState(false);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [referenceOpen, setReferenceOpen] = useState(false);
  const [running, setRunning] = useState(false);
  const historyCursorRef = useRef<number | null>(null);

  // External draft loads (ghost echo click, History pick, palette) focus + place caret.
  useEffect(() => {
    if (commandFocusToken === 0) return;
    const id = window.requestAnimationFrame(() => {
      const input = inputRef.current;
      if (!input) return;
      input.focus();
      const len = useUiStore.getState().commandDraft.length;
      input.setSelectionRange(len, len);
      setCursor(len);
      historyCursorRef.current = null;
    });
    return () => window.cancelAnimationFrame(id);
  }, [commandFocusToken]);

  const completion = useMemo(
    () => (open ? getCompletions(draft, cursor, state) : { start: cursor, end: cursor, items: [] }),
    [open, draft, cursor, state],
  );
  const showCompletions = open && completion.items.length > 0;

  // Every row repeating the same description is noise: show per-row meta only
  // when the rows actually differ.
  const uniformMeta = useMemo(() => {
    if (completion.items.length < 2) return false;
    const first = completionMeta(completion.items[0]);
    return completion.items.every((item) => completionMeta(item) === first);
  }, [completion.items]);

  // Live help: the highlighted command candidate while the caret is still on the
  // command name, otherwise the command the line already starts with.
  const help = useMemo<CommandSpecEntry | null>(() => {
    if (!open) return null;
    const active = completion.items[selectedIndex] ?? completion.items[0];
    if (active?.kind === 'command') return getCatalogSpec(active.value) ?? null;
    return describeCommand(draft, cursor)?.spec ?? null;
  }, [open, completion.items, selectedIndex, draft, cursor]);

  const popVisible = open && (showCompletions || help !== null);

  useLayoutEffect(() => {
    if (!popVisible) return;
    const measure = () => {
      if (fieldRef.current) setFieldLeft(Math.round(fieldRef.current.offsetLeft));
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [popVisible]);

  useEffect(() => {
    setSelectedIndex((index) => Math.min(index, Math.max(0, completion.items.length - 1)));
  }, [completion.items.length]);

  useEffect(() => {
    if (!showCompletions) return;
    const el = document.getElementById(`ms-cmd-opt-${selectedIndex}`);
    el?.scrollIntoView({ block: 'nearest' });
  }, [selectedIndex, showCompletions]);

  const syncCaret = (value: string, nextCursor: number) => {
    setCommandDraft(value);
    setCursor(nextCursor);
    setOpen(true);
    window.requestAnimationFrame(() => {
      const input = inputRef.current;
      if (input && document.activeElement === input) {
        input.setSelectionRange(nextCursor, nextCursor);
      }
    });
  };

  const applyItem = (item: CompletionItem) => {
    const next = applyCompletion(draft, { start: completion.start, end: completion.end }, item);
    historyCursorRef.current = null;
    syncCaret(next.line, next.cursor);
    setSelectedIndex(0);
  };

  const execute = async () => {
    const line = draft.trim();
    if (!line || running) return;
    setRunning(true);
    setOpen(false);
    historyCursorRef.current = null;
    try {
      const outcome = await studioApi.executeCommand(line, 'cli');
      if (outcome.status === 'error') {
        setInlineError({
          message: outcome.message || `Command failed: ${line}`,
          compatibility: outcome.compatibility,
        });
      } else {
        setInlineError(null);
        setCommandDraft('');
        setCursor(0);
      }
    } catch (err) {
      setInlineError({ message: err instanceof Error ? err.message : String(err) });
    } finally {
      setRunning(false);
      inputRef.current?.focus();
    }
  };

  const recallHistory = (direction: 'up' | 'down') => {
    const history = state.commandHistory;
    if (history.length === 0) return;
    let index = historyCursorRef.current;
    if (direction === 'up') {
      index = index === null ? history.length - 1 : Math.max(0, index - 1);
    } else {
      if (index === null) return;
      index = index + 1;
      if (index >= history.length) {
        historyCursorRef.current = null;
        syncCaret('', 0);
        return;
      }
    }
    historyCursorRef.current = index;
    const line = history[index];
    syncCaret(line, line.length);
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape') {
      if (popVisible) {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
      }
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (showCompletions) {
        event.preventDefault();
        const count = completion.items.length;
        setSelectedIndex((index) =>
          event.key === 'ArrowDown' ? (index + 1) % count : (index - 1 + count) % count,
        );
        return;
      }
      if (open && completion.items.length === 0 && draft.trim().length > 0) {
        // Completion was open but empty; fall through to history when the field is untouched.
      }
      event.preventDefault();
      recallHistory(event.key === 'ArrowUp' ? 'up' : 'down');
      return;
    }
    if (event.key === 'Tab') {
      event.preventDefault();
      if (showCompletions) {
        const item = completion.items[selectedIndex] ?? completion.items[0];
        if (item) applyItem(item);
        return;
      }
      const fresh = getCompletions(draft, cursor, state);
      if (fresh.items.length === 0) return;
      if (fresh.items.length === 1) {
        const next = applyCompletion(draft, { start: fresh.start, end: fresh.end }, fresh.items[0]);
        historyCursorRef.current = null;
        syncCaret(next.line, next.cursor);
        setOpen(true);
        setSelectedIndex(0);
      } else {
        setOpen(true);
        setSelectedIndex(0);
      }
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      // Enter always runs what was typed; Tab is the key that accepts a
      // completion, so a finished line never gets rewritten instead of run.
      void execute();
    }
  };

  const onPickHistory = (line: string) => {
    setHistoryOpen(false);
    loadCommand(line);
  };

  const onPickReference = (line: string) => {
    setReferenceOpen(false);
    loadCommand(line);
  };

  const onBlur = (event: FocusEvent<HTMLInputElement>) => {
    const next = event.relatedTarget as Node | null;
    if (next && document.getElementById('ms-cmd-pop')?.contains(next)) return;
    setOpen(false);
  };

  return (
    <footer className='ms-cmd' data-testid='command-bar' aria-label='PyMOL command bar'>
      {inlineError && (
        <div className='ms-cmd__error' role='alert' data-testid='command-error'>
          <CircleAlert size={14} strokeWidth={1.75} className='ms-cmd__error-icon' aria-hidden='true' />
          <span className='ms-cmd__error-text'>
            {inlineError.message}
            {inlineError.compatibility && (
              <span className='ms-cmd__error-compat' data-compat={inlineError.compatibility}>
                {inlineError.compatibility}
              </span>
            )}
          </span>
          <button
            type='button'
            className='ms-cmd__error-close'
            aria-label='Dismiss command error'
            onClick={() => setInlineError(null)}
          >
            <X size={14} strokeWidth={1.75} />
          </button>
        </div>
      )}

      <div className='ms-cmd__bar'>
        <label className='ms-cmd__prompt' htmlFor='ms-cmd-input'>
          PyMOL&gt;
        </label>
        <div className='ms-cmd__field' ref={fieldRef}>
          <input
            ref={inputRef}
            id='ms-cmd-input'
            className='ms-cmd__input'
            type='text'
            role='combobox'
            aria-expanded={showCompletions}
            aria-controls='ms-cmd-listbox'
            aria-autocomplete='list'
            aria-activedescendant={showCompletions ? `ms-cmd-opt-${selectedIndex}` : undefined}
            aria-label='PyMOL command input'
            aria-invalid={inlineError ? true : undefined}
            title='Tab completes · Enter runs · ↑/↓ recall history'
            placeholder='Type a command, e.g. show cartoon, polymer'
            autoComplete='off'
            autoCapitalize='off'
            spellCheck={false}
            value={draft}
            onChange={(e) => {
              const value = e.target.value;
              setCommandDraft(value);
              setCursor(e.target.selectionStart ?? value.length);
              setOpen(true);
              setSelectedIndex(0);
              historyCursorRef.current = null;
              if (inlineError) setInlineError(null);
            }}
            onClick={(e) => {
              setCursor(e.currentTarget.selectionStart ?? draft.length);
            }}
            onKeyUp={(e) => {
              if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) {
                setCursor(e.currentTarget.selectionStart ?? draft.length);
                setOpen(true);
              }
            }}
            onKeyDown={onKeyDown}
            onBlur={onBlur}
          />
          {state.profile.showGhostCommandEcho && state.ghostEcho && (
            <button
              type='button'
              className='ms-cmd__ghost'
              title={`Fill input with: ${state.ghostEcho}`}
              onClick={() => {
                if (state.ghostEcho) loadCommand(state.ghostEcho);
              }}
            >
              <span aria-hidden='true'>↳ last:</span> {state.ghostEcho}
            </button>
          )}
        </div>
        <button
          ref={referenceBtnRef}
          type='button'
          className='ms-cmd__btn ms-cmd__btn--icon'
          aria-haspopup='dialog'
          aria-expanded={referenceOpen}
          aria-label='Commands and syntax'
          title='Commands and syntax'
          onClick={() => {
            setHistoryOpen(false);
            setReferenceOpen((value) => !value);
          }}
        >
          <CircleHelp size={16} strokeWidth={1.75} />
        </button>
        <button
          ref={historyBtnRef}
          type='button'
          className='ms-cmd__btn'
          aria-haspopup='dialog'
          aria-expanded={historyOpen}
          aria-label='History'
          title='Command history (fills input, does not execute)'
          onClick={() => {
            setReferenceOpen(false);
            setHistoryOpen((value) => !value);
          }}
        >
          <History size={15} strokeWidth={1.75} />
          <span className='ms-cmd__btn-label'>History</span>
        </button>
        <button
          type='button'
          className='ms-cmd__btn ms-cmd__btn--run ms-cmd__btn--icon'
          disabled={running || draft.trim().length === 0}
          aria-label='Run command (Enter)'
          title={
            running
              ? 'A command is already running…'
              : draft.trim().length === 0
                ? 'Type a command, then run it with Enter'
                : 'Run command (Enter)'
          }
          onClick={() => void execute()}
        >
          <Play size={15} strokeWidth={1.5} fill='currentColor' />
        </button>
      </div>

      {popVisible && (
        <div
          className='ms-cmd__pop'
          id='ms-cmd-pop'
          style={{ '--ms-cmd-field-left': `${fieldLeft}px` } as CSSProperties}
        >
          {showCompletions && (
            <ul
              className='ms-completions'
              id='ms-cmd-listbox'
              role='listbox'
              aria-label='Command completions'
            >
              {completion.items.map((item, index) => (
                <li key={`${item.kind}-${item.value}-${index}`}>
                  <button
                    id={`ms-cmd-opt-${index}`}
                    type='button'
                    role='option'
                    aria-selected={index === selectedIndex}
                    className={classNames('ms-completion', index === selectedIndex && 'is-active')}
                    title={item.kind === 'command' ? getCatalogSpec(item.value)?.summary : undefined}
                    onMouseDown={(e) => e.preventDefault()}
                    onMouseEnter={() => setSelectedIndex(index)}
                    onClick={() => applyItem(item)}
                  >
                    <span className='ms-completion__value'>{item.value}</span>
                    {item.tag && <span className='ms-completion__tag'>{item.tag}</span>}
                    {item.syntax ? (
                      <span className='ms-completion__syntax'>
                        {item.syntax.startsWith(`${item.value} `)
                          ? item.syntax.slice(item.value.length + 1)
                          : item.syntax}
                      </span>
                    ) : (
                      !uniformMeta &&
                      completionMeta(item) && (
                        <span className='ms-completion__meta'>{completionMeta(item)}</span>
                      )
                    )}
                  </button>
                </li>
              ))}
            </ul>
          )}
          {help && (
            <div
              className={classNames('ms-cmd__hint', showCompletions && 'is-divided')}
              data-testid='command-hint'
              title={help.summary}
            >
              {!showCompletions && <span className='ms-cmd__hint-format'>{help.syntax}</span>}
              {help.unsupported && <span className='ms-cmd__hint-tag'>not available</span>}
              <button
                type='button'
                className='ms-cmd__hint-example'
                title={`Fill input with: ${help.example}`}
                aria-label={`Fill example: ${help.example}`}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => loadCommand(help.example)}
              >
                <span aria-hidden='true'>e.g.</span> {help.example}
              </button>
              {showCompletions ? (
                <span className='ms-cmd__hint-keys' aria-hidden='true'>
                  <kbd className='ms-kbd'>Tab</kbd>
                </span>
              ) : null}
            </div>
          )}
        </div>
      )}

      {historyOpen && (
        <Popover
          anchor={historyBtnRef.current}
          onClose={() => setHistoryOpen(false)}
          placement='top-end'
          role='dialog'
          ariaLabel='Command history'
          width={360}
        >
          <HistoryPanel history={state.commandHistory} onPick={onPickHistory} />
        </Popover>
      )}

      {referenceOpen && (
        <Popover
          anchor={referenceBtnRef.current}
          onClose={() => setReferenceOpen(false)}
          placement='top-end'
          role='dialog'
          ariaLabel='Commands and syntax'
          width={420}
        >
          <CommandReferencePanel onPick={onPickReference} />
        </Popover>
      )}
    </footer>
  );
}
