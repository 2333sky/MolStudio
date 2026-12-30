import {
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';

export type RangeSliderValue = [number, number];

export interface RangeSliderProps {
  label: string;
  value?: RangeSliderValue;
  defaultValue?: RangeSliderValue;
  onChange?: (value: RangeSliderValue) => void;
  onPreview?: (value: RangeSliderValue) => void;
  onCommit?: (value: RangeSliderValue) => void;
  min?: number;
  max?: number;
  step?: number;
  /** Minimum separation between the two thumbs (default 0, so min <= max). */
  minGap?: number;
  isDisabled?: boolean;
  disabled?: boolean;
  minLabel?: string;
  maxLabel?: string;
  formatValue?: (value: number) => string;
  units?: string;
  showValues?: boolean;
  isLabelHidden?: boolean;
  id?: string;
  /** Placed on the outer wrapper; thumbs get `${testId}-min` / `${testId}-max`. */
  'data-testid'?: string;
  'aria-describedby'?: string;
}

function clampRound(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return min;
  return Number(Math.min(max, Math.max(min, v)).toFixed(12));
}

/**
 * Dual-thumb min/max range selector built from two stacked native
 * `<input type="range">` elements.
 * - Track of `<input>` has `pointer-events: none`; thumbs have `pointer-events: auto`.
 * - Pointer drag emits `onPreview` per step and one `onCommit` on release/blur
 *   (or `onChange` directly when neither `onPreview` nor `onCommit` is given).
 * - Keyboard arrows/Home/End clamp min <= max and commit once per key press.
 */
export function RangeSlider({
  label,
  value,
  defaultValue,
  onChange,
  onPreview,
  onCommit,
  min = 0,
  max = 100,
  step = 1,
  minGap = 0,
  isDisabled,
  disabled,
  minLabel,
  maxLabel,
  formatValue,
  units,
  showValues = true,
  isLabelHidden = false,
  id,
  'data-testid': testId,
  'aria-describedby': ariaDescribedBy,
}: RangeSliderProps) {
  const autoId = useId();
  const rootId = id ?? `ms-range-${autoId}`;
  const off = Boolean(isDisabled || disabled);
  const hasSplit = Boolean(onPreview || onCommit);

  const initialPair = (): RangeSliderValue => {
    const raw = value ?? defaultValue ?? [min, max];
    const a = clampRound(raw[0], min, max);
    const b = clampRound(raw[1], min, max);
    return a <= b ? [a, b] : [b, a];
  };

  const [innerValue, setInnerValue] = useState<RangeSliderValue>(initialPair);
  const rawPair = value ?? innerValue;
  const a = clampRound(rawPair[0], min, max);
  const b = clampRound(rawPair[1], min, max);
  const baseMin = a <= b ? a : b;
  const baseMax = a <= b ? b : a;

  const [localPair, setLocalPair] = useState<RangeSliderValue | null>(null);
  const draggingThumbRef = useRef<0 | 1 | null>(null);
  const dirtyRef = useRef(false);
  const latestRef = useRef<RangeSliderValue>([baseMin, baseMax]);

  useEffect(() => {
    if (draggingThumbRef.current === null) {
      latestRef.current = [baseMin, baseMax];
      setLocalPair(null);
      dirtyRef.current = false;
    }
  }, [baseMin, baseMax]);

  const shown = localPair ?? ([baseMin, baseMax] as RangeSliderValue);
  const minText = `${formatValue ? formatValue(shown[0]) : String(shown[0])}${units ? ` ${units}` : ''}`;
  const maxText = `${formatValue ? formatValue(shown[1]) : String(shown[1])}${units ? ` ${units}` : ''}`;
  const lowPct = max > min ? ((shown[0] - min) / (max - min)) * 100 : 0;
  const highPct = max > min ? ((shown[1] - min) / (max - min)) * 100 : 100;

  const commitPair = (next: RangeSliderValue) => {
    latestRef.current = next;
    dirtyRef.current = false;
    setLocalPair(next);
    if (value === undefined) setInnerValue(next);
    if (onCommit) onCommit(next);
    else onChange?.(next);
  };

  const applyMove = (thumb: 0 | 1, rawTarget: number, isKeyboard: boolean) => {
    if (off) return;
    const current = localPair ?? ([baseMin, baseMax] as RangeSliderValue);
    const target = clampRound(rawTarget, min, max);
    let next: RangeSliderValue;
    if (thumb === 0) {
      const upper = Math.max(min, Number((current[1] - minGap).toFixed(12)));
      const v = clampRound(Math.min(target, upper), min, max);
      next = [v, Math.max(v, current[1])];
    } else {
      const lower = Math.min(max, Number((current[0] + minGap).toFixed(12)));
      const v = clampRound(Math.max(target, lower), min, max);
      next = [Math.min(v, current[0]), v];
    }
    setLocalPair(next);
    latestRef.current = next;
    if (hasSplit) {
      onPreview?.(next);
      if (isKeyboard) {
        commitPair(next);
      } else {
        dirtyRef.current = true;
      }
    } else {
      if (value === undefined) setInnerValue(next);
      onChange?.(next);
    }
  };

  const handleThumbKeyDown = (thumb: 0 | 1, e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (off) return;
    const current = localPair ?? ([baseMin, baseMax] as RangeSliderValue);
    const baseVal = current[thumb];
    let nextVal: number | null = null;
    if (e.key === 'ArrowRight' || e.key === 'ArrowUp') nextVal = Number((baseVal + step).toFixed(12));
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') nextVal = Number((baseVal - step).toFixed(12));
    else if (e.key === 'Home') nextVal = thumb === 0 ? min : current[0];
    else if (e.key === 'End') nextVal = thumb === 1 ? max : current[1];
    else if (e.key === 'Escape' && localPair !== null) {
      e.preventDefault();
      e.stopPropagation();
      draggingThumbRef.current = null;
      dirtyRef.current = false;
      setLocalPair(null);
      return;
    }
    if (nextVal === null) return;
    e.preventDefault();
    applyMove(thumb, nextVal, true);
  };

  const thumbConfigs: Array<{ idx: 0 | 1; labelText: string; suffix: string }> = [
    { idx: 0, labelText: minLabel ?? `${label} min`, suffix: 'min' },
    { idx: 1, labelText: maxLabel ?? `${label} max`, suffix: 'max' },
  ];

  return (
    <div
      id={id}
      className={`ms-ui-range-slider${off ? ' is-disabled' : ''}`}
      data-testid={testId}
    >
      <div className="ms-ui-range-slider__head">
        <span className={isLabelHidden ? 'ms-sr-only' : 'ms-ui-range-slider__label'}>{label}</span>
        {showValues ? (
          <span className="ms-ui-range-slider__values" aria-hidden="true">
            <span className="ms-ui-range-slider__pill" data-testid={testId ? `${testId}-value-min` : undefined}>
              {minText}
            </span>
            <span className="ms-ui-range-slider__sep">–</span>
            <span className="ms-ui-range-slider__pill" data-testid={testId ? `${testId}-value-max` : undefined}>
              {maxText}
            </span>
          </span>
        ) : null}
      </div>
      <div className="ms-ui-range-slider__stage">
        <span className="ms-ui-range-slider__rail" aria-hidden="true" />
        <span
          className="ms-ui-range-slider__segment"
          aria-hidden="true"
          style={{ left: `${lowPct}%`, width: `${Math.max(0, highPct - lowPct)}%` }}
        />
        {thumbConfigs.map(({ idx, labelText, suffix }) => (
          <input
            key={suffix}
            id={idx === 0 ? `${rootId}-min` : `${rootId}-max`}
            type="range"
            role="slider"
            className={`ms-ui-range-slider__input ms-ui-range-slider__input--${suffix}`}
            data-testid={testId ? `${testId}-${suffix}` : undefined}
            value={shown[idx]}
            min={min}
            max={max}
            step={step}
            disabled={off}
            style={
              {
                '--ms-slider-pct': `${idx === 0 ? lowPct : highPct}%`,
              } as CSSProperties
            }
            aria-label={labelText}
            aria-valuemin={min}
            aria-valuemax={max}
            aria-valuenow={shown[idx]}
            aria-disabled={off ? 'true' : undefined}
            aria-describedby={ariaDescribedBy}
            onPointerDown={() => {
              if (off) return;
              draggingThumbRef.current = idx;
              dirtyRef.current = false;
              latestRef.current = shown;
            }}
            onChange={(e) => {
              if (off) return;
              applyMove(idx, Number(e.target.value), false);
            }}
            onKeyDown={(e) => handleThumbKeyDown(idx, e)}
            onPointerUp={() => {
              if (off || draggingThumbRef.current !== idx) return;
              draggingThumbRef.current = null;
              if (dirtyRef.current && hasSplit) commitPair(latestRef.current);
              dirtyRef.current = false;
            }}
            onPointerCancel={() => {
              if (draggingThumbRef.current !== idx) return;
              draggingThumbRef.current = null;
              dirtyRef.current = false;
              setLocalPair(null);
            }}
            onBlur={() => {
              if (draggingThumbRef.current !== idx) return;
              if (!off && dirtyRef.current && hasSplit) {
                commitPair(latestRef.current);
              }
              draggingThumbRef.current = null;
              dirtyRef.current = false;
            }}
          />
        ))}
      </div>
    </div>
  );
}
