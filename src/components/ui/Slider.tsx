import {
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';

export interface SliderProps {
  label: string;
  value: number;
  onChange?: (value: number) => void;
  onPreview?: (value: number) => void;
  onCommit?: (value: number) => void;
  min?: number;
  max?: number;
  step?: number;
  isDisabled?: boolean;
  disabled?: boolean;
  isLabelHidden?: boolean;
  formatValue?: (value: number) => string;
  valueDisplay?: 'tooltip' | 'text' | 'none' | 'pill';
  id?: string;
  error?: string;
  'data-testid'?: string;
  units?: string;
  /** Double-click on the range input resets and commits this value once. */
  defaultValue?: number;
  /** Opt-in evenly spaced tick count (aria-hidden, non-interactive). */
  ticks?: number;
  /** Opt-in explicit tick positions in value units (aria-hidden, non-interactive). */
  marks?: ReadonlyArray<number>;
}

function clampRound(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return min;
  const clamped = Math.min(max, Math.max(min, v));
  return Number(clamped.toFixed(12));
}

/**
 * Range slider on a native <input type="range"> with separated live preview and
 * single history commit.
 * - Pointer drag / continuous input calls `onPreview` (when given) per movement
 *   and `onCommit` once on release (or blur if uncommitted). Without preview/commit
 *   callbacks, `onChange` fires directly on input (legacy behavior).
 * - Arrow/Home/End keys step deterministically and commit once per key press.
 * - `--ms-slider-pct` inline custom property paints a flat accent fill on track.
 */
export function Slider({
  label,
  value,
  onChange,
  onPreview,
  onCommit,
  min = 0,
  max = 1,
  step = 0.01,
  isDisabled,
  disabled,
  isLabelHidden = true,
  formatValue,
  valueDisplay = 'tooltip',
  id,
  error,
  'data-testid': testId,
  units,
  defaultValue,
  ticks,
  marks,
}: SliderProps) {
  const autoId = useId();
  const inputId = id ?? `ms-slider-${autoId}`;
  const errorId = `${inputId}-error`;
  const off = Boolean(isDisabled || disabled);
  const [localValue, setLocalValue] = useState<number | null>(null);
  const draggingRef = useRef(false);
  const dirtyRef = useRef(false);
  const latestRef = useRef(value);
  const valueRef = useRef(value);
  valueRef.current = value;

  useEffect(() => {
    if (!draggingRef.current) {
      latestRef.current = value;
      setLocalValue(null);
      dirtyRef.current = false;
    }
  }, [value]);

  const shown = localValue ?? value;
  const formatted = formatValue ? formatValue(shown) : String(shown);
  const hasSplit = Boolean(onPreview || onCommit);
  const pct = max > min ? ((clampRound(shown, min, max) - min) / (max - min)) * 100 : 0;

  const emitCommit = (next: number) => {
    if (onCommit) onCommit(next);
    else onChange?.(next);
    latestRef.current = next;
    dirtyRef.current = false;
  };

  const handleKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (off) return;
    const base = clampRound(localValue ?? valueRef.current, min, max);
    let next: number | null = null;
    if (e.key === 'ArrowRight' || e.key === 'ArrowUp') next = clampRound(base + step, min, max);
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') next = clampRound(base - step, min, max);
    else if (e.key === 'Home') next = min;
    else if (e.key === 'End') next = max;
    else if (e.key === 'Escape' && localValue !== null) {
      e.preventDefault();
      e.stopPropagation();
      setLocalValue(null);
      dirtyRef.current = false;
      return;
    }
    if (next === null) return;
    e.preventDefault();
    if (hasSplit) {
      onPreview?.(next);
      emitCommit(next);
    } else {
      onChange?.(next);
    }
  };

  const tickPositions: number[] | null =
    marks && marks.length > 0
      ? marks
          .filter((m) => Number.isFinite(m))
          .map((m) => (max > min ? ((Math.min(max, Math.max(min, m)) - min) / (max - min)) * 100 : 0))
      : ticks && Number.isFinite(ticks) && ticks >= 2
        ? Array.from({ length: Math.floor(ticks) }, (_, i) => (i / (Math.floor(ticks) - 1)) * 100)
        : null;

  return (
    <div className={`ms-ui-slider-field${off ? ' is-disabled' : ''}`}>
      <div className="ms-ui-slider-head">
        <label
          htmlFor={inputId}
          className={isLabelHidden ? 'ms-ui-sr-only ms-ui-slider-label' : 'ms-ui-slider-label'}
        >
          {label}
        </label>
        {valueDisplay === 'text' ? (
          <span className="ms-ui-slider-value">
            {formatted}
            {units ? <span className="ms-ui-slider-units">{units}</span> : null}
          </span>
        ) : null}
      </div>
      <div className="ms-ui-slider-wrap">
        <input
          id={inputId}
          type="range"
          role="slider"
          className="ms-ui-slider-input"
          data-testid={testId}
          value={shown}
          min={min}
          max={max}
          step={step}
          disabled={off}
          style={{ '--ms-slider-pct': `${pct}%` } as CSSProperties}
          title={valueDisplay === 'tooltip' ? `${formatted}${units ? ` ${units}` : ''}` : undefined}
          aria-label={isLabelHidden ? label : undefined}
          aria-valuemin={min}
          aria-valuemax={max}
          aria-valuenow={shown}
          aria-valuetext={formatted}
          aria-disabled={off ? 'true' : undefined}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? errorId : undefined}
          onPointerDown={() => {
            if (off) return;
            draggingRef.current = true;
            dirtyRef.current = false;
            latestRef.current = shown;
          }}
          onChange={(e) => {
            if (off) return;
            const next = clampRound(Number(e.target.value), min, max);
            latestRef.current = next;
            setLocalValue(next);
            if (hasSplit) {
              dirtyRef.current = true;
              onPreview?.(next);
            } else {
              onChange?.(next);
            }
          }}
          onDoubleClick={(e) => {
            if (off || defaultValue === undefined) return;
            e.preventDefault();
            const next = clampRound(defaultValue, min, max);
            draggingRef.current = false;
            dirtyRef.current = false;
            setLocalValue(next);
            if (hasSplit) {
              onPreview?.(next);
              emitCommit(next);
            } else {
              onChange?.(next);
            }
          }}
          onKeyDown={handleKeyDown}
          onPointerUp={() => {
            if (off || !draggingRef.current) return;
            draggingRef.current = false;
            if (dirtyRef.current && hasSplit) emitCommit(latestRef.current);
            dirtyRef.current = false;
          }}
          onPointerCancel={() => {
            if (!draggingRef.current) return;
            draggingRef.current = false;
            dirtyRef.current = false;
            setLocalValue(null);
          }}
          onBlur={() => {
            if (!off && dirtyRef.current && hasSplit) {
              emitCommit(latestRef.current);
            }
            draggingRef.current = false;
            dirtyRef.current = false;
          }}
        />
        {valueDisplay === 'pill' ? (
          <span className="ms-ui-slider-pill" aria-hidden="true">
            {formatted}
            {units ? <span className="ms-ui-slider-pill__unit">{units}</span> : null}
          </span>
        ) : null}
      </div>
      {tickPositions ? (
        <div className="ms-ui-slider-ticks" aria-hidden="true">
          {tickPositions.map((left, i) => (
            <span key={i} className="ms-ui-slider-tick" style={{ left: `${left}%` }} />
          ))}
        </div>
      ) : null}
      {error ? (
        <div id={errorId} className="ms-ui-field-error" role="alert">
          {error}
        </div>
      ) : null}
    </div>
  );
}
