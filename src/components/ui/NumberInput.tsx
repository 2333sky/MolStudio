import { useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { Minus, Plus, TriangleAlert, X } from 'lucide-react';
import { InfoTip } from './InfoTip';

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
  /** Double-click on the visible label resets and commits this value once. */
  defaultValue?: number;
  /** Opt-in `-` / `+` stepper buttons (>=40x40 by default via `--ms-num-step-size`). */
  steppers?: boolean;
  /** Opt-in quick-value buttons rendered below the input (>=40x40). */
  presets?: ReadonlyArray<number>;
  /** Non-button `<InfoTip>` next to the label carrying explanatory text. */
  labelTooltip?: string;
  /** `md` keeps the 40px input box; `sm` is a compact 32px opt-in (40px in hydrophob section). */
  size?: 'sm' | 'md';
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
 * - Invalid state: red border + non-button warning icon (title) + `.ms-sr-only`
 *   `role="alert"` node referenced from `aria-describedby`.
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
  defaultValue,
  steppers = false,
  presets,
  labelTooltip,
  size = 'md',
}: NumberInputProps) {
  const autoId = useId();
  const inputId = id ?? `ms-num-${autoId}`;
  const unitId = `${inputId}-unit`;
  const errorId = `${inputId}-error`;
  const off = Boolean(isDisabled || disabled);

  const [draft, setDraft] = useState(() => formatNumber(value));
  const [editing, setEditing] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const draftRef = useRef(formatNumber(value));
  const committedDraftRef = useRef(formatNumber(value));
  const lastCommittedNumberRef = useRef<number | null | undefined>(value);
  const valueRef = useRef(value);
  valueRef.current = value;

  useEffect(() => {
    if (!editing) {
      const formatted = formatNumber(value);
      draftRef.current = formatted;
      setDraft((prev) => (prev === formatted ? prev : formatted));
      committedDraftRef.current = formatted;
      lastCommittedNumberRef.current = value;
    }
  }, [value, editing]);

  const writeDraft = (nextDraft: string) => {
    draftRef.current = nextDraft;
    setDraft(nextDraft);
  };

  const emitCheck = (check: DraftCheck): boolean => {
    if (check.ok && check.kind === 'clear') {
      onClear?.();
      committedDraftRef.current = '';
      lastCommittedNumberRef.current = null;
      writeDraft('');
      setLocalError(null);
      return true;
    }
    if (check.ok && check.kind === 'number') {
      if (!Object.is(check.value, lastCommittedNumberRef.current)) {
        lastCommittedNumberRef.current = check.value;
        onChange?.(check.value);
      }
      committedDraftRef.current = formatNumber(check.value);
      writeDraft(committedDraftRef.current);
      setLocalError(null);
      return true;
    }
    return false;
  };

  const commitDraft = (keepErrorOnInvalid: boolean) => {
    const currentDraft = draftRef.current;
    if (currentDraft === committedDraftRef.current && !localError) return;
    const check = checkDraft(currentDraft, { min, max, isIntegerOnly, hasClear });
    if (!emitCheck(check) && !keepErrorOnInvalid) {
      // Blur with an invalid intermediate draft: abandon it, never write domain state.
      const formatted = formatNumber(valueRef.current);
      committedDraftRef.current = formatted;
      writeDraft(formatted);
      setLocalError(null);
    } else if (!check.ok && keepErrorOnInvalid) {
      setLocalError(check.message);
    }
  };

  const commitDirectNumber = (next: number) => {
    const clamped = Math.min(
      max !== undefined ? max : next,
      Math.max(min !== undefined ? min : next, next),
    );
    const clean = isIntegerOnly ? Math.round(clamped) : Number(clamped.toFixed(12));
    const finalVal = Number.isFinite(clean) ? (Object.is(clean, -0) ? 0 : clean) : next;
    if (!Object.is(finalVal, lastCommittedNumberRef.current)) {
      lastCommittedNumberRef.current = finalVal;
      onChange?.(finalVal);
    }
    committedDraftRef.current = formatNumber(finalVal);
    writeDraft(committedDraftRef.current);
    setLocalError(null);
  };

  const stepSize = typeof step === 'number' && Number.isFinite(step) && step > 0 ? step : 1;

  const stepBy = (direction: 1 | -1, multiplier = 1) => {
    if (off) return;
    const parsedDraft = NUMERIC_RE.test(draftRef.current.trim()) ? Number(draftRef.current.trim()) : NaN;
    const fallbackCommitted = lastCommittedNumberRef.current;
    const base = Number.isFinite(parsedDraft)
      ? parsedDraft
      : typeof fallbackCommitted === 'number' && Number.isFinite(fallbackCommitted)
        ? fallbackCommitted
        : typeof valueRef.current === 'number' && Number.isFinite(valueRef.current)
          ? valueRef.current
          : min ?? 0;
    const rawNext = Number((base + direction * stepSize * multiplier).toFixed(10));
    commitDirectNumber(rawNext);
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
      committedDraftRef.current = formatted;
      writeDraft(formatted);
      setLocalError(null);
      onEscape?.();
    } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      const dir = e.key === 'ArrowUp' ? 1 : -1;
      stepBy(dir, e.shiftKey ? 10 : 1);
    }
  };

  const handleResetDefault = () => {
    if (off || defaultValue === undefined || !Number.isFinite(defaultValue)) return;
    commitDirectNumber(defaultValue);
  };

  const shownError = error ?? localError;
  const describedBy = [
    externalDescribedBy,
    units ? unitId : undefined,
    shownError ? errorId : undefined,
  ].filter(Boolean).join(' ') || undefined;

  const labelEl = (
    <label
      htmlFor={inputId}
      className={isLabelHidden ? 'ms-ui-sr-only ms-ui-number-label' : 'ms-ui-number-label'}
      onDoubleClick={defaultValue !== undefined ? handleResetDefault : undefined}
      title={
        defaultValue !== undefined && !isLabelHidden
          ? `Double-click to reset to ${formatNumber(defaultValue)}`
          : undefined
      }
    >
      {label}
    </label>
  );

  const rangePct =
    min !== undefined &&
    max !== undefined &&
    Number.isFinite(min) &&
    Number.isFinite(max) &&
    max > min &&
    typeof value === 'number' &&
    Number.isFinite(value)
      ? Math.min(100, Math.max(0, ((value - min) / (max - min)) * 100))
      : null;

  const fieldCls = [
    'ms-ui-number-field',
    size === 'sm' ? 'ms-ui-number-field--sm' : '',
    off ? 'is-disabled' : '',
    shownError ? 'is-invalid' : '',
  ].filter(Boolean).join(' ');

  return (
    <div className={fieldCls}>
      {labelTooltip ? (
        <div className="ms-ui-number-label-row">
          {labelEl}
          <InfoTip text={labelTooltip} label={`${label} info`} />
        </div>
      ) : (
        labelEl
      )}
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
            writeDraft(e.target.value);
            if (localError) setLocalError(null);
          }}
          onKeyDown={handleKeyDown}
          onBlur={() => {
            setEditing(false);
            if (!off) commitDraft(false);
            onBlur?.();
          }}
        />
        {shownError ? (
          <span className="ms-ui-number-warn" title={shownError} aria-hidden="true">
            <TriangleAlert size={12} strokeWidth={1.5} />
          </span>
        ) : null}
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
            title={`Clear ${label}`}
            disabled={off}
            onClick={() => {
              if (off) return;
              emitCheck({ ok: true, kind: 'clear' });
            }}
          >
            <X size={12} strokeWidth={1.5} aria-hidden="true" />
          </button>
        ) : null}
        {steppers ? (
          <span className="ms-ui-number-steppers">
            <button
              type="button"
              className="ms-ui-number-step ms-ui-number-step--dec"
              aria-label={`Decrease ${label}`}
              title={`Decrease ${label}`}
              disabled={off}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => stepBy(-1)}
            >
              <Minus size={12} strokeWidth={1.5} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="ms-ui-number-step ms-ui-number-step--inc"
              aria-label={`Increase ${label}`}
              title={`Increase ${label}`}
              disabled={off}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => stepBy(1)}
            >
              <Plus size={12} strokeWidth={1.5} aria-hidden="true" />
            </button>
          </span>
        ) : null}
        {rangePct !== null ? (
          <span className="ms-ui-number-range" aria-hidden="true">
            <span className="ms-ui-number-range__fill" style={{ width: `${rangePct}%` }} />
          </span>
        ) : null}
      </div>
      {presets && presets.length > 0 ? (
        <div className="ms-ui-number-presets" role="group" aria-label={`${label} presets`}>
          {presets.map((p, idx) => (
            <button
              key={`${p}-${idx}`}
              type="button"
              className="ms-ui-number-preset"
              aria-pressed={typeof value === 'number' && value === p}
              disabled={off}
              onClick={() => {
                if (off) return;
                commitDirectNumber(p);
              }}
            >
              {formatNumber(p)}
            </button>
          ))}
        </div>
      ) : null}
      {shownError ? (
        <div id={errorId} className="ms-sr-only ms-ui-sr-only" role="alert">
          {shownError}
        </div>
      ) : null}
    </div>
  );
}
