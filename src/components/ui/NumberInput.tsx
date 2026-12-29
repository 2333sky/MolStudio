import { useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';

export interface NumberInputProps {
  label: string;
  value: number | null | undefined;
  onChange?: (value: number) => void;
  onClear?: () => void;
  min?: number;
  max?: number;
  step?: number;
  isIntegerOnly?: boolean;
  hasClear?: boolean;
  isDisabled?: boolean;
  disabled?: boolean;
  isLabelHidden?: boolean;
  units?: string;
  placeholder?: string;
  id?: string;
  'data-testid'?: string;
  onBlur?: () => void;
  onEnter?: () => void;
  onEscape?: () => void;
  error?: string;
  'aria-describedby'?: string;
}

function formatNumber(value: number | null | undefined): string {
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : '';
}

const NUMERIC_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

type DraftCheck =
  | { ok: true; kind: 'number'; value: number }
  | { ok: true; kind: 'clear' }
  | { ok: false; message: string };

/**
 * Deterministic text draft -> number validation.
 * Intermediate strings ('', '-', '1e'), non-finite values (NaN, Infinity) and
 * out-of-range values are rejected instead of written to domain state.
 */
function checkDraft(raw: string, opts: {
  min?: number;
  max?: number;
  isIntegerOnly?: boolean;
  hasClear?: boolean;
}): DraftCheck {
  const trimmed = raw.trim();
  if (trimmed === '') {
    return opts.hasClear
      ? { ok: true, kind: 'clear' }
      : { ok: false, message: 'Enter a number.' };
  }
  if (!NUMERIC_RE.test(trimmed)) {
    return { ok: false, message: 'Enter a valid number.' };
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) {
    return { ok: false, message: 'Enter a finite number.' };
  }
  if (opts.isIntegerOnly && !Number.isInteger(parsed)) {
    return { ok: false, message: 'Enter a whole number.' };
  }
  if (opts.min !== undefined && parsed < opts.min) {
    return { ok: false, message: `Value must be at least ${opts.min}.` };
  }
  if (opts.max !== undefined && parsed > opts.max) {
    return { ok: false, message: `Value must be at most ${opts.max}.` };
  }
  return { ok: true, kind: 'number', value: Object.is(parsed, -0) ? 0 : parsed };
}

/**
 * Numeric input with an editing string draft separate from the committed number.
 * - Enter commits valid finite in-range values (once, deduplicated on blur).
 * - Blur commits valid edits and reverts invalid drafts to the last value.
 * - Escape restores the last committed value and clears inline errors.
 */
export function NumberInput({
  label,
  value,
  onChange,
  onClear,
  min,
  max,
  step,
  isIntegerOnly,
  hasClear = false,
  isDisabled,
  disabled,
  isLabelHidden = true,
  units,
  placeholder,
  id,
  'data-testid': testId,
  onBlur,
  onEnter,
  onEscape,
  error,
  'aria-describedby': externalDescribedBy,
}: NumberInputProps) {
  const autoId = useId();
  const inputId = id ?? `ms-num-${autoId}`;
  const unitId = `${inputId}-unit`;
  const errorId = `${inputId}-error`;
  const off = Boolean(isDisabled || disabled);

  const [draft, setDraft] = useState(() => formatNumber(value));
  const [editing, setEditing] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const committedDraftRef = useRef(formatNumber(value));
  const lastCommittedNumberRef = useRef<number | null | undefined>(value);
  const valueRef = useRef(value);
  valueRef.current = value;

  useEffect(() => {
    if (!editing) {
      const formatted = formatNumber(value);
      setDraft((prev) => (prev === formatted ? prev : formatted));
      committedDraftRef.current = formatted;
      lastCommittedNumberRef.current = value;
    }
  }, [value, editing]);

  const emitCheck = (check: DraftCheck): boolean => {
    if (check.ok && check.kind === 'clear') {
      onClear?.();
      committedDraftRef.current = '';
      lastCommittedNumberRef.current = null;
      setDraft('');
      setLocalError(null);
      return true;
    }
    if (check.ok && check.kind === 'number') {
      if (!Object.is(check.value, lastCommittedNumberRef.current)) {
        lastCommittedNumberRef.current = check.value;
        onChange?.(check.value);
      }
      committedDraftRef.current = formatNumber(check.value);
      setDraft(committedDraftRef.current);
      setLocalError(null);
      return true;
    }
    return false;
  };

  const commitDraft = (keepErrorOnInvalid: boolean) => {
    const currentDraft = draft;
    if (currentDraft === committedDraftRef.current && !localError) return;
    const check = checkDraft(currentDraft, { min, max, isIntegerOnly, hasClear });
    if (!emitCheck(check) && !keepErrorOnInvalid) {
      // Blur with an invalid intermediate draft: abandon it, never write domain state.
      const formatted = formatNumber(valueRef.current);
      setDraft(formatted);
      committedDraftRef.current = formatted;
      setLocalError(null);
    } else if (!check.ok && keepErrorOnInvalid) {
      setLocalError(check.message);
    }
  };

  const handleKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (off) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      commitDraft(true);
      onEnter?.();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      const formatted = formatNumber(valueRef.current);
      setDraft(formatted);
      committedDraftRef.current = formatted;
      setLocalError(null);
      onEscape?.();
    }
  };

  const shownError = error ?? localError;
  const describedBy = [
    externalDescribedBy,
    units ? unitId : undefined,
    shownError ? errorId : undefined,
  ].filter(Boolean).join(' ') || undefined;

  return (
    <div className={`ms-ui-number-field${off ? ' is-disabled' : ''}`}>
      <label
        htmlFor={inputId}
        className={isLabelHidden ? 'ms-ui-sr-only ms-ui-number-label' : 'ms-ui-number-label'}
      >
        {label}
      </label>
      <div className="ms-ui-number-wrap">
        <input
          id={inputId}
          type="text"
          inputMode="decimal"
          autoComplete="off"
          role="spinbutton"
          className="ms-ui-number-input"
          data-testid={testId}
          value={draft}
          placeholder={placeholder}
          disabled={off}
          aria-disabled={off ? 'true' : undefined}
          aria-invalid={shownError ? true : undefined}
          aria-describedby={describedBy}
          aria-valuemin={min}
          aria-valuemax={max}
          aria-valuenow={
            typeof value === 'number' && Number.isFinite(value) ? value : undefined
          }
          onFocus={() => {
            if (!off) setEditing(true);
          }}
          onChange={(e) => {
            if (off) return;
            setDraft(e.target.value);
            if (localError) setLocalError(null);
          }}
          onKeyDown={handleKeyDown}
          onBlur={() => {
            setEditing(false);
            if (!off) commitDraft(false);
            onBlur?.();
          }}
        />
        {units ? (
          <span id={unitId} className="ms-ui-number-units">
            {units}
          </span>
        ) : null}
        {hasClear && draft !== '' ? (
          <button
            type="button"
            className="ms-ui-number-clear"
            aria-label={`Clear ${label}`}
            disabled={off}
            onClick={() => {
              if (off) return;
              emitCheck({ ok: true, kind: 'clear' });
            }}
          >
            ×
          </button>
        ) : null}
      </div>
      {shownError ? (
        <div id={errorId} className="ms-ui-field-error" role="alert">
          {shownError}
        </div>
      ) : null}
    </div>
  );
}
