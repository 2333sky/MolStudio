import { Check, CircleAlert, Sun } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import { safeCall } from '@/app/actions';
import { classNames, HEX_COLOR_RE, normalizeBackground } from '@/app/format';
import { LIGHTING_PRESETS } from '@/domain/constants';
import {
  legacyLightingToGraphicsSettings,
  lightAnglesFromSetting,
  lightSettingFromAngles,
} from '@/domain/graphicsSettings';
import { CHIMERAX_PRESETS, isPresetModified } from '@/graphics/presets';
import { studioApi, useStudio } from '@/stores/studioStore';
import { ToolPanel } from './ToolPanel';

const BACKGROUNDS = [{ id: 'white', label: 'White', code: '#ffffff' }] as const;

interface ToggleRowProps {
  label: string;
  hint?: string;
  checked: boolean;
  testId: string;
  onChange: (next: boolean) => void;
}

function ToggleRow({ label, hint, checked, testId, onChange }: ToggleRowProps) {
  return (
    <div className="ms-gfx-toggle-row">
      <span className="ms-gfx-toggle-row__text">
        <span className="ms-gfx-toggle-row__label">{label}</span>
        {hint ? <span className="ms-gfx-toggle-row__hint">{hint}</span> : null}
      </span>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        className={classNames('ms-gfx-switch', checked && 'is-on')}
        data-testid={testId}
        onClick={() => onChange(!checked)}
      >
        <span className="ms-gfx-switch__thumb" aria-hidden="true" />
      </button>
    </div>
  );
}

interface RangeRowProps {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  format: (v: number) => string;
  testId: string;
  disabled?: boolean;
  onChange: (value: number) => void;
}

function RangeRow({ label, value, min, max, step, format, testId, disabled, onChange }: RangeRowProps) {
  return (
    <label className={classNames('ms-gfx-range-row', disabled && 'is-disabled')}>
      <span className="ms-gfx-range-row__head">
        <span>{label}</span>
        <span className="ms-gfx-range-row__value">{format(value)}</span>
      </span>
      <input
        type="range"
        aria-label={label}
        data-testid={testId}
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(Number(event.target.value))}
      />
    </label>
  );
}

export function LightingPanel() {
  const lighting = useStudio((state) => state.lighting);
  const graphicsFromStore = useStudio((state) => state.graphics);
  const graphics = graphicsFromStore ?? legacyLightingToGraphicsSettings(lighting);
  const backgroundNorm = normalizeBackground(lighting.background);
  const [hexDraft, setHexDraft] = useState(
    HEX_COLOR_RE.test(lighting.background) ? lighting.background : '#ffffff',
  );
  const [hexError, setHexError] = useState<string | null>(null);

  useEffect(() => {
    if (HEX_COLOR_RE.test(lighting.background)) {
      setHexDraft(lighting.background);
    }
  }, [lighting.background]);

  const choosePreset = (preset: (typeof LIGHTING_PRESETS)[number]['id']) => {
    void safeCall(() => studioApi.applyGraphicsPreset(preset), 'Set lighting preset');
  };

  const chooseChimerax = (id: string) => {
    void safeCall(() => studioApi.applyGraphicsPreset(id), 'Apply ChimeraX preset');
  };

  const patchGraphics = (patch: Parameters<typeof studioApi.updateGraphicsSettings>[0], label: string) => {
    void safeCall(() => studioApi.updateGraphicsSettings(patch), label);
  };

  const chooseBackground = (value: 'white') => {
    setHexError(null);
    void safeCall(() => studioApi.setBackground(value), 'Set background');
  };

  const applyHex = (event: FormEvent) => {
    event.preventDefault();
    const value = hexDraft.trim();
    if (!HEX_COLOR_RE.test(value)) {
      setHexError('Use a hex color such as #ffffff.');
      return;
    }
    setHexError(null);
    void safeCall(() => studioApi.setBackground(value), 'Set background');
  };

  const resetLighting = () => {
    setHexError(null);
    void safeCall(() => studioApi.resetGraphicsSettings(), 'Reset lighting');
  };

  const activePresetId = graphics.preset?.id ?? null;
  const activeChimerax = CHIMERAX_PRESETS.find((p) => p.id === activePresetId);
  const activeModified = activeChimerax ? isPresetModified(graphics, activeChimerax) : false;

  const keyAngles = lightAnglesFromSetting(graphics.lighting.keyLight);
  const keyLight = graphics.lighting.keyLight;
  const ao = graphics.effects.ambientOcclusion;
  const shadow = graphics.effects.shadow;
  const outline = graphics.effects.outline;
  const fog = graphics.effects.fog;
  const dof = graphics.effects.depthOfField;

  return (
    <ToolPanel toolId="lighting" title="Lighting" icon={Sun}>
      <div
        className="ms-gfx-root"
        data-active-preset={activePresetId ?? ''}
        data-preset-modified={activeModified ? 'true' : 'false'}
      >
        <div className="ms-field">
          <span className="ms-field__label" id="graphics-chimerax-label">
            ChimeraX lighting presets
          </span>
          <div
            className="ms-lighting-list"
            role="radiogroup"
            aria-labelledby="graphics-chimerax-label"
            data-testid="chimerax-preset-list"
          >
            {CHIMERAX_PRESETS.map((preset) => {
              const active = activePresetId === preset.id;
              const modified = active && isPresetModified(graphics, preset);
              return (
                <button
                  key={preset.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  className={classNames('ms-lighting-option ms-gfx-option', active && 'is-active')}
                  data-chimerax-preset={preset.id}
                  data-graphics-preset={preset.id}
                  data-testid={`graphics-preset-${preset.id}`}
                  title={preset.description}
                  onClick={() => chooseChimerax(preset.id)}
                >
                  <span className={classNames('ms-lighting-swatch', `ms-gfx-swatch--${preset.id}`)} aria-hidden="true" />
                  <span className="ms-lighting-option__text">
                    <span className="ms-gfx-option__topline">
                      <span className="ms-lighting-option__label">{preset.name}</span>
                      <span className="ms-gfx-badge">ChimeraX</span>
                    </span>
                    <span className="ms-gfx-option__meta">
                      <span>{preset.compatibility}</span>
                      {modified ? (
                        <span
                          className="ms-gfx-modified"
                          data-testid={`graphics-modified-${preset.id}`}
                          data-modified="true"
                        >
                          Modified
                        </span>
                      ) : null}
                    </span>
                  </span>
                  {active && !modified ? (
                    <Check size={14} className="ms-lighting-option__check" aria-hidden="true" />
                  ) : null}
                </button>
              );
            })}
          </div>
          {activeChimerax && activeChimerax.warnings.length > 0 ? (
            <p className="ms-gfx-note" data-testid="active-preset-note">
              {activeChimerax.warnings[0]}
            </p>
          ) : null}
        </div>

        <fieldset className="ms-gfx-section" data-testid="silhouette-section">
          <legend className="ms-field__label">Silhouette</legend>
          <ToggleRow
            label="Silhouette"
            hint="Independent of presets"
            checked={outline.enabled}
            testId="silhouette-toggle"
            onChange={(enabled) => patchGraphics({ effects: { outline: { enabled } } }, 'Toggle silhouette')}
          />
          <div className="ms-gfx-color-row">
            <label className="ms-gfx-toggle-row__label" htmlFor="silhouette-color-input">
              Silhouette color
            </label>
            <input
              id="silhouette-color-input"
              type="color"
              className="ms-gfx-color-input"
              aria-label="Silhouette color"
              data-testid="silhouette-color"
              value={outline.color}
              onChange={(event) =>
                patchGraphics({ effects: { outline: { color: event.target.value } } }, 'Set silhouette color')
              }
            />
          </div>
        </fieldset>

        <fieldset className="ms-gfx-section" data-testid="gfx-lighting-section">
          <legend className="ms-field__label">Fine lighting</legend>
          <RangeRow
            label="Ambient intensity"
            value={graphics.lighting.ambientIntensity}
            min={0}
            max={1.5}
            step={0.05}
            format={(v) => v.toFixed(2)}
            testId="gfx-ambient-intensity"
            onChange={(ambientIntensity) => patchGraphics({ lighting: { ambientIntensity } }, 'Set ambient intensity')}
          />
          <RangeRow
            label="Key light intensity"
            value={keyLight.intensity}
            min={0}
            max={1.5}
            step={0.05}
            format={(v) => v.toFixed(2)}
            testId="gfx-key-intensity"
            onChange={(intensity) => patchGraphics({ lighting: { keyLight: { intensity } } }, 'Set key intensity')}
          />
          <RangeRow
            label="Key inclination"
            value={keyAngles.inclination}
            min={15}
            max={165}
            step={5}
            format={(v) => `${Math.round(v)}°`}
            testId="gfx-key-inclination"
            onChange={(inclination) => {
              const next = lightSettingFromAngles(
                { inclination, azimuth: keyAngles.azimuth },
                keyLight.intensity,
                keyLight.color,
              );
              patchGraphics({ lighting: { keyLight: { direction: next.direction } } }, 'Set key inclination');
            }}
          />
          <RangeRow
            label="Key azimuth"
            value={keyAngles.azimuth}
            min={0}
            max={360}
            step={10}
            format={(v) => `${Math.round(v)}°`}
            testId="gfx-key-azimuth"
            onChange={(azimuth) => {
              const next = lightSettingFromAngles(
                { inclination: keyAngles.inclination, azimuth },
                keyLight.intensity,
                keyLight.color,
              );
              patchGraphics({ lighting: { keyLight: { direction: next.direction } } }, 'Set key azimuth');
            }}
          />
        </fieldset>

        <fieldset className="ms-gfx-section" data-testid="gfx-effects-section">
          <legend className="ms-field__label">Effects</legend>
          <ToggleRow
            label="Ambient occlusion"
            checked={ao.enabled}
            testId="gfx-ao-toggle"
            onChange={(enabled) => patchGraphics({ effects: { ambientOcclusion: { enabled } } }, 'Toggle AO')}
          />
          <RangeRow
            label="AO radius"
            value={ao.radius}
            min={3}
            max={8}
            step={0.5}
            format={(v) => v.toFixed(1)}
            testId="gfx-ao-radius"
            disabled={!ao.enabled}
            onChange={(radius) => patchGraphics({ effects: { ambientOcclusion: { radius } } }, 'Set AO radius')}
          />
          <ToggleRow
            label="Directional shadow"
            checked={shadow.enabled}
            testId="gfx-shadow-toggle"
            onChange={(enabled) => patchGraphics({ effects: { shadow: { enabled } } }, 'Toggle shadow')}
          />
          <ToggleRow
            label="Depth fog"
            checked={fog.enabled}
            testId="gfx-fog-toggle"
            onChange={(enabled) => patchGraphics({ effects: { fog: { enabled } } }, 'Toggle fog')}
          />
          <RangeRow
            label="Fog strength"
            value={fog.strength}
            min={65}
            max={100}
            step={5}
            format={(v) => String(v)}
            testId="gfx-fog-strength"
            disabled={!fog.enabled}
            onChange={(strength) => patchGraphics({ effects: { fog: { strength } } }, 'Set fog strength')}
          />
          <ToggleRow
            label="Depth of field"
            checked={dof.enabled}
            testId="gfx-dof-toggle"
            onChange={(enabled) =>
              patchGraphics({ effects: { depthOfField: { enabled } } }, 'Toggle depth of field')
            }
          />
          <label className="ms-gfx-select-row">
            <span>Antialiasing</span>
            <select
              className="ms-input"
              aria-label="Antialiasing"
              data-testid="gfx-antialiasing"
              value={graphics.effects.antialiasing}
              onChange={(event) =>
                patchGraphics(
                  { effects: { antialiasing: event.target.value as 'off' | 'default' | 'high' } },
                  'Set antialiasing',
                )
              }
            >
              <option value="default">Default (SMAA)</option>
              <option value="off">Off</option>
              <option value="high">High (FXAA)</option>
            </select>
          </label>
        </fieldset>

        <details className="ms-gfx-legacy" open data-testid="legacy-preset-section">
          <summary className="ms-field__label">Legacy presets</summary>
          <div className="ms-lighting-list" role="radiogroup" aria-label="Legacy presets">
            {LIGHTING_PRESETS.map((preset) => {
              const active = activePresetId === preset.id;
              return (
                <button
                  key={preset.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  className={classNames('ms-lighting-option', active && 'is-active')}
                  data-lighting-preset={preset.id}
                  title={preset.hint}
                  onClick={() => choosePreset(preset.id)}
                >
                  <span className={classNames('ms-lighting-swatch', `ms-lighting-swatch--${preset.id}`)} aria-hidden="true" />
                  <span className="ms-lighting-option__text">
                    <span className="ms-lighting-option__label">{preset.label}</span>
                    <span className="ms-lighting-option__hint">{preset.hint}</span>
                  </span>
                  {active ? <Check size={14} className="ms-lighting-option__check" aria-hidden="true" /> : null}
                </button>
              );
            })}
          </div>
        </details>

        <div className="ms-field">
          <span className="ms-field__label" id="lighting-bg-label">
            Background
          </span>
          <div className="ms-bg-grid" role="group" aria-labelledby="lighting-bg-label">
            {BACKGROUNDS.map((bg) => {
              const active = backgroundNorm === bg.id;
              return (
                <button
                  key={bg.id}
                  type="button"
                  className={classNames('ms-bg-btn', active && 'is-active')}
                  aria-pressed={active}
                  data-lighting-bg={bg.id}
                  onClick={() => chooseBackground(bg.id)}
                >
                  <span className="ms-bg-btn__swatch" style={{ background: bg.code }} aria-hidden="true" />
                  <span className="ms-bg-btn__text">
                    <span className="ms-bg-btn__label">{bg.label}</span>
                  </span>
                  {active ? <Check size={14} className="ms-bg-btn__check" aria-hidden="true" /> : null}
                </button>
              );
            })}
          </div>
        </div>

        <form className="ms-field" onSubmit={applyHex}>
          <label className="ms-field__label" htmlFor="lighting-hex">
            Custom color
          </label>
          <div className="ms-panel-form__row">
            <span
              className="ms-hex-preview"
              style={{
                background: HEX_COLOR_RE.test(hexDraft.trim()) ? hexDraft.trim() : 'transparent',
              }}
              aria-hidden="true"
            />
            <input
              id="lighting-hex"
              className="ms-input ms-input--mono ms-input--sm"
              value={hexDraft}
              onChange={(event) => {
                setHexDraft(event.target.value);
                setHexError(null);
              }}
              placeholder="#ffffff"
              spellCheck={false}
              aria-invalid={Boolean(hexError)}
            />
            <button type="submit" className="ms-btn ms-btn--sm">
              Apply
            </button>
          </div>
          {hexError ? (
            <p className="ms-error-text" role="alert">
              <CircleAlert size={16} /> {hexError}
            </p>
          ) : null}
        </form>

        <button
          type="button"
          className="ms-btn ms-btn--sm ms-btn--ghost ms-tool-panel__reset"
          onClick={resetLighting}
        >
          Reset to Classic · white
        </button>
      </div>
    </ToolPanel>
  );
}
