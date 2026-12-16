import { Check, CircleAlert, Sun } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import { safeCall } from '@/app/actions';
import { classNames, HEX_COLOR_RE, normalizeBackground } from '@/app/format';
import { LIGHTING_PRESETS } from '@/domain/constants';
import { studioApi, useStudio } from '@/stores/studioStore';
import { ToolPanel } from './ToolPanel';

const BACKGROUNDS = [
  { id: 'dark', label: 'Dark', code: '#0b1016' },
  { id: 'white', label: 'White', code: '#ffffff' },
] as const;

export function LightingPanel() {
  const lighting = useStudio((state) => state.lighting);
  const backgroundNorm = normalizeBackground(lighting.background);
  const [hexDraft, setHexDraft] = useState(
    HEX_COLOR_RE.test(lighting.background) ? lighting.background : '#0b1016',
  );
  const [hexError, setHexError] = useState<string | null>(null);

  useEffect(() => {
    if (HEX_COLOR_RE.test(lighting.background)) {
      setHexDraft(lighting.background);
    }
  }, [lighting.background]);

  const choosePreset = (preset: (typeof LIGHTING_PRESETS)[number]['id']) => {
    void safeCall(() => studioApi.setLightingPreset(preset), 'Set lighting preset');
  };

  const chooseBackground = (value: 'dark' | 'white') => {
    setHexError(null);
    void safeCall(() => studioApi.setBackground(value), 'Set background');
  };

  const applyHex = (event: FormEvent) => {
    event.preventDefault();
    const value = hexDraft.trim();
    if (!HEX_COLOR_RE.test(value)) {
      setHexError('Use a hex color such as #0b1016.');
      return;
    }
    setHexError(null);
    void safeCall(() => studioApi.setBackground(value), 'Set background');
  };

  const resetLighting = () => {
    setHexError(null);
    void safeCall(async () => {
      studioApi.setLightingPreset('classic');
      await studioApi.setBackground('dark');
    }, 'Reset lighting');
  };

  return (
    <ToolPanel toolId="lighting" title="Lighting" icon={Sun}>
      <p className="ms-tool-panel__desc">
        Scene-style presets and viewport background. Presets are raster approximations — ray-traced
        output is not claimed.
      </p>

      <div className="ms-field">
        <span className="ms-field__label" id="lighting-preset-label">
          Preset
        </span>
        <div
          className="ms-lighting-list"
          role="radiogroup"
          aria-labelledby="lighting-preset-label"
        >
          {LIGHTING_PRESETS.map((preset) => {
            const active = lighting.preset === preset.id;
            return (
              <button
                key={preset.id}
                type="button"
                role="radio"
                aria-checked={active}
                className={classNames('ms-lighting-option', active && 'is-active')}
                data-lighting-preset={preset.id}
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
        <p className="ms-hint">
          If the GPU cannot render a preset, the engine falls back and reports a warning in the
          Console.
        </p>
      </div>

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
                  <span className="ms-bg-btn__code">{bg.code}</span>
                </span>
                {active ? <Check size={13} className="ms-bg-btn__check" aria-hidden="true" /> : null}
              </button>
            );
          })}
        </div>
      </div>

      <form className="ms-field" onSubmit={applyHex}>
        <label className="ms-field__label" htmlFor="lighting-hex">
          Custom background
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
            className="ms-input ms-input--mono"
            value={hexDraft}
            onChange={(event) => {
              setHexDraft(event.target.value);
              setHexError(null);
            }}
            placeholder="#0b1016"
            spellCheck={false}
            aria-invalid={Boolean(hexError)}
          />
          <button type="submit" className="ms-btn ms-btn--sm">
            Apply
          </button>
        </div>
        {hexError ? (
          <p className="ms-error-text" role="alert">
            <CircleAlert size={12} /> {hexError}
          </p>
        ) : (
          <p className="ms-hint">Six-digit hex color; accepts #rgb shorthand.</p>
        )}
      </form>

      <button
        type="button"
        className="ms-btn ms-btn--sm ms-btn--ghost ms-tool-panel__reset"
        onClick={resetLighting}
      >
        Reset to Classic · dark
      </button>
    </ToolPanel>
  );
}
