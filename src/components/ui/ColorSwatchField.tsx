import { useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { Pipette } from 'lucide-react';

export interface ColorSwatchFieldProps {
  label: string;
  value: string;
  onChange?: (value: string) => void;
  isDisabled?: boolean;
  disabled?: boolean;
  id?: string;
  /** Render a compact monospace hex input next to the swatch (default false). */
  showHex?: boolean;
  /** Render an eyedropper `<button>` only when `window.EyeDropper` is supported. */
  eyedropper?: boolean;
  'data-testid'?: string;
}

/**
 * Normalize 3/6-digit hex (with or without `#`) to `#rrggbb`. Case follows
 * `reference` casing (uppercase hex letters -> uppercase, otherwise lowercase).
 */
export function normalizeHexColor(raw: string, reference = ''): string | null {
  const trimmed = raw.trim().replace(/^#/, '');
  if (!/^(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(trimmed)) return null;
  const full = trimmed.length === 3
    ? trimmed.split('').map((ch) => ch + ch).join('')
    : trimmed;
  const upper = /[A-F]/.test(reference);
  return `#${upper ? full.toUpperCase() : full.toLowerCase()}`;
}

function toColorPickerValue(value: string): string {
  return normalizeHexColor(value, value) ?? '#000000';
}

interface EyeDropperLike {
  open: () => Promise<{ sRGBHex: string }>;
}

export function ColorSwatchField({
  label,
  value,
  onChange,
  isDisabled,
  disabled,
  id,
  showHex = false,
  eyedropper = false,
  'data-testid': testId,
}: ColorSwatchFieldProps) {
  const autoId = useId();
  const colorId = id ?? `ms-color-${autoId}`;
  const off = Boolean(isDisabled || disabled);

  const [hexDraft, setHexDraft] = useState(() => normalizeHexColor(value, value) ?? value);
  const [hexEditing, setHexEditing] = useState(false);
  const [hexInvalid, setHexInvalid] = useState(false);
  const lastHexCommitRef = useRef(normalizeHexColor(value, value) ?? value);

  useEffect(() => {
    const formatted = normalizeHexColor(value, value) ?? value;
    lastHexCommitRef.current = formatted;
    if (!hexEditing) {
      setHexDraft(formatted);
      setHexInvalid(false);
    }
  }, [value, hexEditing]);

  const commitHex = (raw: string): boolean => {
    const normalized = normalizeHexColor(raw, value);
    if (!normalized) return false;
    if (!Object.is(normalized, lastHexCommitRef.current)) {
      lastHexCommitRef.current = normalized;
      onChange?.(normalized);
    }
    setHexDraft(normalized);
    setHexInvalid(false);
    return true;
  };

  const handleHexKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (off) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      if (!commitHex(hexDraft)) setHexInvalid(true);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      setHexDraft(normalizeHexColor(value, value) ?? value);
      setHexInvalid(false);
    }
  };

  const supportsEyeDropper =
    eyedropper &&
    typeof window !== 'undefined' &&
    typeof (window as unknown as { EyeDropper?: unknown }).EyeDropper === 'function';

  const handleEyeDropper = async () => {
    if (off) return;
    const Ctor = (window as unknown as { EyeDropper?: new () => EyeDropperLike }).EyeDropper;
    if (!Ctor) return;
    try {
      const result = await new Ctor().open();
      const picked = result?.sRGBHex;
      if (typeof picked === 'string') {
        const normalized = normalizeHexColor(picked, value) ?? picked;
        onChange?.(normalized);
      }
    } catch {
      // User cancelled the eyedropper or OS denied access: no-op.
    }
  };

  return (
    <div className={`ms-ui-color-swatch${off ? ' is-disabled' : ''}`}>
      <input
        id={colorId}
        type="color"
        className="ms-ui-color-swatch__input"
        data-testid={testId}
        aria-label={label}
        value={toColorPickerValue(value)}
        disabled={off}
        onChange={(e) => {
          if (!off) onChange?.(e.target.value);
        }}
      />
      {showHex ? (
        <input
          type="text"
          className="ms-ui-color-swatch__hex"
          aria-label={`${label} hex`}
          data-testid={testId ? `${testId}-hex` : undefined}
          value={hexDraft}
          disabled={off}
          spellCheck={false}
          autoComplete="off"
          aria-invalid={hexInvalid ? true : undefined}
          onFocus={() => setHexEditing(true)}
          onChange={(e) => {
            if (off) return;
            setHexDraft(e.target.value);
            if (hexInvalid) setHexInvalid(false);
          }}
          onKeyDown={handleHexKeyDown}
          onBlur={() => {
            setHexEditing(false);
            if (!off && !commitHex(hexDraft)) {
              setHexDraft(normalizeHexColor(value, value) ?? value);
              setHexInvalid(false);
            }
          }}
        />
      ) : null}
      <label htmlFor={colorId} className="ms-ui-color-swatch__label">
        {label}
      </label>
      {supportsEyeDropper ? (
        <button
          type="button"
          className="ms-ui-color-swatch__eyedropper"
          aria-label={`Pick ${label} from screen`}
          title={`Pick ${label} from screen`}
          disabled={off}
          onClick={() => void handleEyeDropper()}
        >
          <Pipette size={14} strokeWidth={1.5} aria-hidden="true" />
        </button>
      ) : null}
    </div>
  );
}
