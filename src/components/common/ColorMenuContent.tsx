import { useState } from 'react';
import { Check, ChevronDown, ChevronRight, CircleAlert } from 'lucide-react';
import { PYMOL_COLOR_GROUPS, PYMOL_COLOR_SWATCHES } from '@/domain/constants';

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

/**
 * PyMOL's C (color) menu: scheme items (by element / by chain / by ss /
 * spectrum / auto) followed by the nine named-color ramp groups — reds,
 * greens, blues, yellows, magentas, cyans, oranges, tints, grays — with the
 * exact PyMOL color names and values.
 */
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
  const [openScheme, setOpenScheme] = useState<'element' | 'spectrum' | null>(null);
  const hasElementRows = Boolean(elements && elements.length > 0 && onPickElementColor);

  const schemeRow = (
    id: string,
    label: string,
    opts: { expandable?: boolean; hint?: string; disabled?: boolean; onClick?: () => void },
  ) => {
    const expanded = openScheme === id;
    return (
      <button
        key={id}
        type="button"
        role="menuitem"
        className="ms-menu__item ms-color-scheme"
        disabled={opts.disabled}
        aria-expanded={opts.expandable ? expanded : undefined}
        title={opts.hint}
        onClick={() => {
          if (opts.expandable) {
            setOpenScheme(expanded ? null : (id as 'element' | 'spectrum'));
            setExpandedElem(null);
          } else {
            opts.onClick?.();
          }
        }}
      >
        <span className="ms-menu__label">{label}</span>
        {opts.expandable ? (
          <span className="ms-color-scheme__chevron" aria-hidden="true">
            {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          </span>
        ) : null}
      </button>
    );
  };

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

      <div className="ms-menu" role="group" aria-label="Color schemes">
        {schemeRow('element', 'by element', {
          expandable: hasElementRows,
          hint: hasElementRows ? 'Color each element separately' : 'CPK colors by element',
          onClick: () => onPickTheme('element'),
        })}
        {openScheme === 'element' && hasElementRows ? (
          <div className="ms-element-list" role="group" aria-label="Color by element">
            {elements!.map((elem) => {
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
                      {PYMOL_COLOR_SWATCHES.map((color) => (
                        <button
                          key={`${elem}:${color.name}`}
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
                            onPickElementColor!(elem, color.name);
                          }}
                        />
                      ))}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        ) : null}
        {schemeRow('chain', 'by chain', { hint: 'Color each chain distinctly', onClick: () => onPickTheme('chain') })}
        {schemeRow('ss', 'by ss', { hint: 'Helix / sheet / loop', onClick: () => onPickTheme('ss') })}
        {schemeRow('spectrum', 'spectrum', { expandable: true, hint: 'Rainbow and property spectra' })}
        {openScheme === 'spectrum' ? (
          <div className="ms-color-spectrum" role="group" aria-label="Spectrum coloring">
            <button
              type="button"
              role="menuitem"
              className="ms-menu__item ms-color-scheme"
              title="Rainbow along the sequence (blue → red)"
              onClick={() => onPickTheme('spectrum')}
            >
              <span
                className="ms-color-spectrum__ramp"
                style={{ background: 'linear-gradient(90deg, #0000ff, #00ffff, #00ff00, #ffff00, #ff0000)' }}
                aria-hidden="true"
              />
              <span className="ms-menu__label">rainbow</span>
            </button>
            <button
              type="button"
              role="menuitem"
              className="ms-menu__item ms-color-scheme"
              title="Experimental temperature factor"
              onClick={() => onPickTheme('bfactor')}
            >
              <span
                className="ms-color-spectrum__ramp"
                style={{ background: 'linear-gradient(90deg, #3b82f6, #22d3ee, #22c55e, #facc15, #ef4444)' }}
                aria-hidden="true"
              />
              <span className="ms-menu__label">b-factor</span>
            </button>
            <button
              type="button"
              role="menuitem"
              className="ms-menu__item ms-color-scheme"
              disabled={!plddtAvailable}
              title={plddtAvailable ? 'Predicted confidence (AlphaFold)' : 'No pLDDT data in the loaded structure'}
              onClick={() => onPickTheme('plddt')}
            >
              <span
                className="ms-color-spectrum__ramp"
                style={{ background: 'linear-gradient(90deg, #ff7d45, #ffdb00, #65b0f6, #0053d6)' }}
                aria-hidden="true"
              />
              <span className="ms-menu__label">pLDDT</span>
            </button>
          </div>
        ) : null}
        {schemeRow('auto', 'auto', { hint: 'PyMOL auto-color: distinct carbon color per object', onClick: () => onPickTheme('auto') })}
      </div>

      <hr className="ms-menu__divider" />

      <div className="ms-color-groups" role="group" aria-label="PyMOL color palette">
        {PYMOL_COLOR_GROUPS.map((group) => (
          <div className="ms-color-group" key={group.id} role="group" aria-label={group.label}>
            <span className="ms-color-group__name">{group.id}</span>
            <div className="ms-color-group__strip">
              {group.colors.map((color) => {
                const active = activeHex === color.hex.toLowerCase() && !colorMixed;
                return (
                  <button
                    key={color.name}
                    type="button"
                    role="menuitem"
                    className={active ? 'ms-swatch ms-swatch--ramp is-active' : 'ms-swatch ms-swatch--ramp'}
                    style={{ backgroundColor: color.hex }}
                    title={`${color.label} (${color.name})`}
                    aria-label={`Color ${color.label}`}
                    aria-pressed={active}
                    data-color={color.name}
                    onClick={() => onPickColor(color.name)}
                  >
                    {active ? (
                      <Check
                        size={11}
                        strokeWidth={3}
                        style={{ color: isLightColor(color.hex) ? '#04151d' : '#ffffff' }}
                      />
                    ) : null}
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </div>

      {feedback ? (
        <p className="ms-error-text ms-color-menu__feedback" role="alert">
          <CircleAlert size={16} /> {feedback}
        </p>
      ) : null}
    </div>
  );
}