import { useState } from 'react';
import { Check, ChevronDown, ChevronRight, CircleAlert } from 'lucide-react';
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

/** CPK-style badge colors and names for the per-element coloring rows. */
const ELEMENT_INFO: Record<string, { name: string; hex: string }> = {
  H: { name: 'Hydrogen', hex: '#e6e6e6' },
  C: { name: 'Carbon', hex: '#909090' },
  N: { name: 'Nitrogen', hex: '#3050f8' },
  O: { name: 'Oxygen', hex: '#ff0d0d' },
  F: { name: 'Fluorine', hex: '#90e050' },
  NA: { name: 'Sodium', hex: '#ab5cf2' },
  MG: { name: 'Magnesium', hex: '#8aff00' },
  P: { name: 'Phosphorus', hex: '#ff8000' },
  S: { name: 'Sulfur', hex: '#e6c640' },
  CL: { name: 'Chlorine', hex: '#1ff01f' },
  K: { name: 'Potassium', hex: '#8f40d4' },
  CA: { name: 'Calcium', hex: '#3dff00' },
  MN: { name: 'Manganese', hex: '#9c7ac7' },
  FE: { name: 'Iron', hex: '#e06633' },
  CO: { name: 'Cobalt', hex: '#f090a0' },
  NI: { name: 'Nickel', hex: '#50d050' },
  CU: { name: 'Copper', hex: '#c88033' },
  ZN: { name: 'Zinc', hex: '#7d80b0' },
  SE: { name: 'Selenium', hex: '#ffa100' },
  BR: { name: 'Bromine', hex: '#a62929' },
  I: { name: 'Iodine', hex: '#940094' },
};

function elementInfo(elem: string): { name: string; hex: string } {
  return ELEMENT_INFO[elem.toUpperCase()] ?? { name: elem, hex: '#b8c0cc' };
}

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
  /** PyMOL-style per-element coloring: `color <name>, <target> and elem X`. */
  elements?: string[];
  onPickElementColor?: (elem: string, colorName: string) => void;
  feedback?: string | null;
  heading?: string;
}

export function ColorMenuContent({
  currentColor,
  colorMixed = false,
  plddtAvailable = false,
  onPickColor,
  onPickTheme,
  elements,
  onPickElementColor,
  feedback,
  heading,
}: ColorMenuContentProps) {
  const activeHex = currentColor?.toLowerCase() ?? null;
  const [expandedElem, setExpandedElem] = useState<string | null>(null);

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
      {elements && elements.length > 0 && onPickElementColor ? (
        <>
          <hr className="ms-menu__divider" />
          <div className="ms-menu__heading">Color by element</div>
          <div className="ms-element-list" role="group" aria-label="Color by element">
            {elements.map((elem) => {
              const info = elementInfo(elem);
              const expanded = expandedElem === elem;
              return (
                <div key={elem} className={expanded ? 'ms-element-row is-expanded' : 'ms-element-row'}>
                  <button
                    type="button"
                    role="menuitem"
                    className="ms-element-row__head"
                    aria-expanded={expanded}
                    title={`Color all ${info.name} atoms`}
                    onClick={() => setExpandedElem(expanded ? null : elem)}
                  >
                    <span className="ms-element-row__badge" style={{ background: info.hex }} aria-hidden="true">
                      {elem}
                    </span>
                    <span className="ms-element-row__name">{info.name}</span>
                    <span className="ms-element-row__chevron" aria-hidden="true">
                      {expanded ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
                    </span>
                  </button>
                  {expanded ? (
                    <div className="ms-color-grid ms-color-grid--element" role="group" aria-label={`Color for ${info.name}`}>
                      {COLOR_PALETTE.map((color) => (
                        <button
                          key={color.name}
                          type="button"
                          role="menuitem"
                          className="ms-swatch"
                          style={{ backgroundColor: color.hex }}
                          title={`${color.label} ${info.name} (${elem})`}
                          aria-label={`Color ${info.name} ${color.label}`}
                          data-color={color.name}
                          data-element={elem}
                          onClick={() => {
                            setExpandedElem(null);
                            onPickElementColor(elem, color.name);
                          }}
                        />
                      ))}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        </>
      ) : null}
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
