import { useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';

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
  valueDisplay?: 'tooltip' | 'text' | 'none';
  id?: string;
  error?: string;
  'data-testid'?: string;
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
          <span className="ms-ui-slider-value">{formatted}</span>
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
          onKeyDown={handleKeyDown}
          onPointerUp={() => {
            if (off || !draggingRef.current) return;
            draggingRef.current = false;
            if (dirtyRef.current && hasSplit) emitCommit(latestRef.current);
            dirtyRef.current = false;
            setLocalValue(null);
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
            setLocalValue(null);
          }}
        />
      </div>
      {error ? (
        <div id={errorId} className="ms-ui-field-error" role="alert">
          {error}
        </div>
      ) : null}
    </div>
  );
}
