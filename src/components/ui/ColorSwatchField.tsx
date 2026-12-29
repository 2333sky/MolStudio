export interface ColorSwatchFieldProps {
  label: string;
  value: string;
  onChange?: (value: string) => void;
  isDisabled?: boolean;
  'data-testid'?: string;
}

export function ColorSwatchField({ label, value, onChange, isDisabled, 'data-testid': testId }: ColorSwatchFieldProps) {
  return (
    <label className="ms-ui-color-swatch">
      <input
        type="color"
        data-testid={testId}
        aria-label={label}
        value={/^#[0-9a-f]{6}$/i.test(value) ? value : '#000000'}
        disabled={isDisabled}
        onChange={(e) => onChange?.(e.target.value)}
      />
      <span className="ms-ui-color-swatch__label">{label}</span>
    </label>
  );
}
