import { Check, CircleAlert } from 'lucide-react';
import { COLOR_PALETTE } from '@/domain/constants';

export interface ColorThemeOption {
  id: string;
  label: string;
  hint: string;
  swatch: string;
  needsPlddt?: boolean;
}

export const COLOR_THEMES: ColorThemeOption[] = [
  {
    id: 'chain',
    label: 'Chain',
    hint: 'Color each chain distinctly',
    swatch: 'linear-gradient(90deg, #60a5fa, #34d399, #fbbf24, #f472b6)',
  },
  {
    id: 'element',
    label: 'Element',
    hint: 'CPK colors by element',
    swatch: 'linear-gradient(90deg, #94a3b8, #f87171, #60a5fa, #fbbf24)',
  },
  {
    id: 'ss',
    label: 'Secondary structure',
    hint: 'Helix / sheet / loop',
    swatch: 'linear-gradient(90deg, #f87171, #fbbf24, #34d399)',
  },
  {
    id: 'bfactor',
    label: 'B-factor',
    hint: 'Experimental temperature factor',
    swatch: 'linear-gradient(90deg, #1d4ed8, #e2e8f0, #dc2626)',
  },
  {
    id: 'plddt',
    label: 'pLDDT',
    hint: 'Predicted confidence — requires pLDDT data',
    swatch: 'linear-gradient(90deg, #f97316, #fde047, #67e8f9, #1d4ed8)',
    needsPlddt: true,
  },
];

function isLightColor(hex: string): boolean {
  const normalized = hex.replace('#', '');
  const value =
    normalized.length === 3
      ? normalized
          .split('')
          .map((char) => char + char)
          .join('')
      : normalized;
  if (value.length !== 6) return false;
  const red = parseInt(value.slice(0, 2), 16);
  const green = parseInt(value.slice(2, 4), 16);
  const blue = parseInt(value.slice(4, 6), 16);
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue > 150;
}

interface ColorMenuContentProps {
  currentColor: string | null;
  colorMixed?: boolean;
  plddtAvailable?: boolean;
  onPickColor: (colorName: string) => void;
  onPickTheme: (themeId: string) => void;
  feedback?: string | null;
  heading?: string;
}

export function ColorMenuContent({
  currentColor,
  colorMixed = false,
  plddtAvailable = false,
  onPickColor,
  onPickTheme,
  feedback,
  heading,
}: ColorMenuContentProps) {
  const activeHex = currentColor?.toLowerCase() ?? null;

  return (
    <div className="ms-color-menu">
      {heading ? (
        <div className="ms-color-menu__head">
          <span className="ms-menu__heading">{heading}</span>
          {colorMixed ? (
            <span className="ms-color-menu__mixed" title="Selection spans multiple colors">
              <span className="ms-color-menu__mixed-ring" /> Mixed
            </span>
          ) : null}
        </div>
      ) : null}
      <div className="ms-color-grid" role="group" aria-label="Color palette">
        {COLOR_PALETTE.map((color) => {
          const active = activeHex === color.hex.toLowerCase() && !colorMixed;
          return (
            <button
              key={color.name}
              type="button"
              role="menuitem"
              className={active ? 'ms-swatch is-active' : 'ms-swatch'}
              style={{ backgroundColor: color.hex }}
              title={`${color.label} (${color.name})`}
              aria-label={`Color ${color.label}`}
              aria-pressed={active}
              data-color={color.name}
              onClick={() => onPickColor(color.name)}
            >
              {active ? (
                <Check
                  size={16}
                  strokeWidth={3}
                  style={{ color: isLightColor(color.hex) ? '#04151d' : '#ffffff' }}
                />
              ) : null}
            </button>
          );
        })}
      </div>
      <hr className="ms-menu__divider" />
      <div className="ms-menu__heading">Color by property</div>
      <div className="ms-menu" role="group" aria-label="Color themes">
        {COLOR_THEMES.map((theme) => {
          const disabled = Boolean(theme.needsPlddt && !plddtAvailable);
          return (
            <button
              key={theme.id}
              type="button"
              role="menuitem"
              className="ms-menu__item ms-theme-item"
              disabled={disabled}
              title={disabled ? 'No pLDDT data in the loaded structure' : theme.hint}
              onClick={() => onPickTheme(theme.id)}
            >
              <span className="ms-theme-swatch" style={{ background: theme.swatch }} />
              <span className="ms-theme-text">
                <span className="ms-menu__label">{theme.label}</span>
                <span className="ms-theme-hint">
                  {disabled ? 'No pLDDT data' : theme.hint}
                </span>
              </span>
            </button>
          );
        })}
      </div>
      {feedback ? (
        <p className="ms-error-text ms-color-menu__feedback" role="alert">
          <CircleAlert size={16} /> {feedback}
        </p>
      ) : null}
    </div>
  );
}
