import { Box, Grid3x3, Info, RotateCcw, Sun } from 'lucide-react';
import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { safeCall } from '@/app/actions';
import { HEX_COLOR_RE, normalizeBackground } from '@/app/format';
import {
  MAX_CAMERA_FOV_RADIANS,
  MIN_CAMERA_FOV_RADIANS,
  legacyLightingToGraphicsSettings,
  lightAnglesFromSetting,
  lightSettingFromAngles,
  type GraphicsAntialiasing,
  type GraphicsSettingsPatch,
} from '@/domain/graphicsSettings';
import {
  CHIMERAX_PRESETS,
  LEGACY_GRAPHICS_PRESETS,
  findGraphicsPreset,
  findLegacyGraphicsPreset,
  isPresetModified,
} from '@/graphics/presets';
import { studioApi, useStudio } from '@/stores/studioStore';
import {
  Button,
  Collapsible,
  ColorSwatchField,
  NumberInput,
  Selector,
  Slider,
  Switch,
  TextInput,
} from '@/components/ui';
import { ToolPanel } from './ToolPanel';
import './LightingPanel.css';

const MIN_FOV_DEG = Math.ceil((MIN_CAMERA_FOV_RADIANS * 180) / Math.PI);
const MAX_FOV_DEG = Math.floor((MAX_CAMERA_FOV_RADIANS * 180) / Math.PI);

function toPickerHex(value: string, fallback: string): string {
  if (/^#[0-9a-fA-F]{6}$/.test(value)) return value.toLowerCase();
  if (/^#[0-9a-fA-F]{3}$/.test(value)) {
    return `#${value[1]}${value[1]}${value[2]}${value[2]}${value[3]}${value[3]}`.toLowerCase();
  }
  return fallback;
}

/** Non-interactive lighting schematic icon for a preset card (pure line work). */
function PresetSwatch({ id }: { id: string }) {
  return (
    <svg className="gfx-preset-art" viewBox="0 0 40 28" width={40} height={28} aria-hidden="true" focusable="false">
      {id === 'chimerax-default' ? (
        <>
          <circle cx="23" cy="15" r="7" className="gfx-art-fill-soft" />
          <circle cx="23" cy="15" r="7" className="gfx-art-line" />
          <path d="M5 5 L14 10 M4 11 L12 13 M9 3 L16 7" className="gfx-art-ray" />
        </>
      ) : null}
      {id === 'chimerax-simple' ? (
        <>
          <path d="M4 4 L18 12 L9 22 Z" className="gfx-art-fill-soft" />
          <circle cx="25" cy="15" r="7" className="gfx-art-line" />
          <path d="M5 5 L16 11" className="gfx-art-ray" />
        </>
      ) : null}
      {id === 'chimerax-full' ? (
        <>
          <ellipse cx="25" cy="23" rx="9" ry="2" className="gfx-art-shadow" />
          <circle cx="25" cy="14" r="7" className="gfx-art-fill-soft" />
          <circle cx="25" cy="14" r="7" className="gfx-art-line" />
          <path d="M4 4 L15 10" className="gfx-art-ray" />
          <path d="M16 6 L21 10 M12 10 L17 13" className="gfx-art-tick" />
        </>
      ) : null}
      {id === 'chimerax-soft' ? (
        <>
          <ellipse cx="23" cy="23" rx="8" ry="2" className="gfx-art-shadow-soft" />
          <circle cx="23" cy="14" r="11" className="gfx-art-halo" />
          <circle cx="23" cy="14" r="7" className="gfx-art-line" />
        </>
      ) : null}
      {id === 'chimerax-gentle' ? (
        <>
          <ellipse cx="23" cy="23" rx="5" ry="1.6" className="gfx-art-shadow-soft" />
          <circle cx="23" cy="14" r="10.5" className="gfx-art-halo-dashed" />
          <circle cx="23" cy="14" r="7" className="gfx-art-line" />
        </>
      ) : null}
      {id === 'chimerax-flat' ? (
        <>
          <circle cx="20" cy="14" r="8.5" className="gfx-art-flat-ring" />
          <circle cx="20" cy="14" r="5.5" className="gfx-art-fill-soft" />
        </>
      ) : null}
    </svg>
  );
}

export function LightingPanel({ onClose }: { onClose?: () => void } = {}) {
  const lighting = useStudio((state) => state.lighting);
  const graphicsFromStore = useStudio((state) => state.graphics);
  const cameraMode = useStudio((state) => state.cameraMode);
  const graphics = graphicsFromStore ?? legacyLightingToGraphicsSettings(lighting);
  const backgroundNorm = normalizeBackground(lighting.background);
  const [hexDraft, setHexDraft] = useState(
    HEX_COLOR_RE.test(lighting.background) ? lighting.background : '#ffffff',
  );
  const [hexError, setHexError] = useState<string | null>(null);
  const perspRef = useRef<HTMLInputElement | null>(null);
  const orthoRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (HEX_COLOR_RE.test(lighting.background)) {
      setHexDraft(lighting.background);
    }
  }, [lighting.background]);

  const chooseChimerax = (id: string) => {
    void safeCall(() => studioApi.applyGraphicsPreset(id), 'Apply ChimeraX preset');
  };

  const chooseLegacy = (id: string) => {
    void safeCall(() => {
      if (studioApi.applyLegacyGraphicsPreset) studioApi.applyLegacyGraphicsPreset(id);
      else studioApi.applyGraphicsPreset(id);
    }, 'Apply legacy lighting preset');
  };

  const patchGraphics = (patch: GraphicsSettingsPatch, label: string) => {
    void safeCall(() => studioApi.updateGraphicsSettings(patch), label);
  };

  const applyHex = () => {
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
    void safeCall(() => studioApi.resetGraphicsSettings(), 'Reset graphics');
  };

  const projectionValue = cameraMode ?? graphics.camera.projection;
  const setProjection = (projection: 'perspective' | 'orthographic') => {
    patchGraphics({ camera: { projection } }, 'Set camera projection');
  };

  const onProjectionKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    const next =
      e.key === 'ArrowRight' || e.key === 'ArrowDown'
        ? 'orthographic'
        : e.key === 'ArrowLeft' || e.key === 'ArrowUp'
          ? 'perspective'
          : null;
    if (!next) return;
    e.preventDefault();
    e.stopPropagation();
    setProjection(next);
    (next === 'orthographic' ? orthoRef : perspRef).current?.focus();
  };

  const activePresetId = graphics.preset?.id ?? null;
  const activeChimerax = CHIMERAX_PRESETS.find((p) => p.id === activePresetId);
  const activeDefinition =
    findGraphicsPreset(activePresetId ?? '') && activeChimerax
      ? activeChimerax
      : activePresetId
        ? (findLegacyGraphicsPreset(activePresetId) ?? findGraphicsPreset(activePresetId))
        : undefined;
  const activeModified =
    activeDefinition && (activeChimerax || activeDefinition.legacy)
      ? isPresetModified(graphics, activeDefinition)
      : false;

  const keyAngles = lightAnglesFromSetting(graphics.lighting.keyLight);
  const keyLight = graphics.lighting.keyLight;
  const ao = graphics.effects.ambientOcclusion;
  const shadow = graphics.effects.shadow;
  const outline = graphics.effects.outline;
  const fog = graphics.effects.fog;
  const dof = graphics.effects.depthOfField;
  const fovDeg = Math.round(((graphics.camera?.fov ?? Math.PI / 4) * 180) / Math.PI * 10) / 10;

  return (
    <ToolPanel toolId="lighting" title="Graphics" icon={Sun} onClose={onClose}>
      <div
        className="ms-gfx-root gfx-panel"
        data-active-preset={activePresetId ?? ''}
        data-preset-modified={activeModified ? 'true' : 'false'}
      >
        <section className="gfx-section" aria-labelledby="graphics-chimerax-label">
          <div className="gfx-section-head">
            <span className="ms-field__label" id="graphics-chimerax-label">
              ChimeraX presets
            </span>
            <span className="gfx-section-tag">≈ approximate</span>
          </div>
          <div
            className="ms-lighting-list gfx-preset-grid"
            role="radiogroup"
            aria-labelledby="graphics-chimerax-label"
            data-testid="chimerax-preset-list"
          >
            {CHIMERAX_PRESETS.map((preset) => {
              const active = activePresetId === preset.id;
              const modified = active && isPresetModified(graphics, preset);
              const accessibleLabel = `${preset.name} ChimeraX ${preset.compatibility}`;
              return (
                <Button
                  key={preset.id}
                  variant="secondary"
                  role="radio"
                  aria-checked={active}
                  className={`ms-gfx-preset-btn gfx-preset-card${active ? ' is-active' : ''}`}
                  data-chimerax-preset={preset.id}
                  data-graphics-preset={preset.id}
                  data-testid={`graphics-preset-${preset.id}`}
                  title={preset.description}
                  label={accessibleLabel}
                  onClick={() => chooseChimerax(preset.id)}
                >
                  <span className="gfx-preset-card__inner">
                    <PresetSwatch id={preset.id} />
                    <span className="gfx-preset-card__text">
                      <span className="gfx-preset-card__name">{preset.name}</span>
                      <span className="gfx-preset-card__sub">
                        ChimeraX {preset.compatibility}
                      </span>
                    </span>
                    {modified ? (
                      <span
                        className="gfx-preset-modified"
                        data-testid={`graphics-modified-${preset.id}`}
                        data-modified="true"
                      >
                        Modified
                      </span>
                    ) : null}
                  </span>
                </Button>
              );
            })}
          </div>
          {activeChimerax ? (
            <div
              className="gfx-active-strip"
              data-testid="active-preset-note"
              title={activeChimerax.warnings[0] ?? activeChimerax.description}
            >
              <span className="gfx-param-chip">Amb {graphics.lighting.ambientIntensity.toFixed(2)}</span>
              <span className="gfx-param-chip">Key {keyLight.intensity.toFixed(2)}</span>
              <span className={`gfx-param-chip${ao.enabled ? ' is-on' : ''}`}>AO</span>
              <span className={`gfx-param-chip${shadow.enabled ? ' is-on' : ''}`}>Shadow</span>
              <span
                className="gfx-info-hint"
                title={activeChimerax.warnings[0] ?? activeChimerax.description}
                aria-hidden="true"
              >
                <Info size={13} strokeWidth={1.75} />
              </span>
            </div>
          ) : null}
        </section>

        <fieldset className="ms-gfx-section gfx-section" data-testid="gfx-camera-section">
          <legend className="ms-field__label gfx-legend">Projection</legend>
          <div className="gfx-proj-group" role="radiogroup" aria-label="Camera projection">
            <label className={`gfx-proj-option${projectionValue === 'perspective' ? ' is-active' : ''}`}>
              <input
                ref={perspRef}
                type="radio"
                name="graphics-projection"
                value="perspective"
                className="gfx-proj-input"
                checked={projectionValue === 'perspective'}
                data-testid="graphics-projection-perspective"
                onChange={() => setProjection('perspective')}
                onKeyDown={onProjectionKeyDown}
              />
              <Box size={13} strokeWidth={1.6} aria-hidden="true" />
              <span>Perspective</span>
            </label>
            <label className={`gfx-proj-option${projectionValue === 'orthographic' ? ' is-active' : ''}`}>
              <input
                ref={orthoRef}
                type="radio"
                name="graphics-projection"
                value="orthographic"
                className="gfx-proj-input"
                checked={projectionValue === 'orthographic'}
                data-testid="graphics-projection-orthographic"
                onChange={() => setProjection('orthographic')}
                onKeyDown={onProjectionKeyDown}
              />
              <Grid3x3 size={13} strokeWidth={1.6} aria-hidden="true" />
              <span>Orthographic</span>
            </label>
          </div>
          <NumberInput
            label="Field of view"
            units="°"
            isLabelHidden={false}
            value={fovDeg}
            min={MIN_FOV_DEG}
            max={MAX_FOV_DEG}
            step={1}
            data-testid="gfx-fov"
            onChange={(deg) => {
              if (!Number.isFinite(deg)) return;
              const clamped = Math.min(MAX_FOV_DEG, Math.max(MIN_FOV_DEG, deg));
              patchGraphics({ camera: { fov: (clamped * Math.PI) / 180 } }, 'Set field of view');
            }}
          />
        </fieldset>

        <fieldset className="ms-gfx-section gfx-section" data-testid="silhouette-section">
          <legend className="ms-field__label gfx-legend">Silhouette</legend>
          <Switch
            label="Silhouette"
            value={outline.enabled}
            isLabelHidden={false}
            data-testid="silhouette-toggle"
            onChange={(enabled) =>
              patchGraphics({ effects: { outline: { enabled } } }, 'Toggle silhouette')
            }
          />
          <ColorSwatchField
            label="Silhouette color"
            value={outline.color}
            data-testid="silhouette-color"
            onChange={(color) =>
              patchGraphics({ effects: { outline: { color } } }, 'Set silhouette color')
            }
          />
        </fieldset>

        <fieldset className="ms-gfx-section gfx-section" data-testid="gfx-lighting-section">
          <legend className="ms-field__label gfx-legend">Fine lighting</legend>
          <div className="gfx-slider-block">
            <Slider
              label="Ambient intensity"
              value={graphics.lighting.ambientIntensity}
              min={0}
              max={1.5}
              step={0.05}
              isLabelHidden={false}
              formatValue={(v) => v.toFixed(2)}
              valueDisplay="text"
              data-testid="gfx-ambient-intensity"
              onCommit={(ambientIntensity) =>
                patchGraphics({ lighting: { ambientIntensity } }, 'Set ambient intensity')
              }
            />
            <div className="gfx-scale-marks" aria-hidden="true">
              <span>0</span>
              <span>0.4</span>
              <span>0.8</span>
              <span>1.2</span>
              <span>1.5</span>
            </div>
          </div>
          <Slider
            label="Key light intensity"
            value={keyLight.intensity}
            min={0}
            max={1.5}
            step={0.05}
            isLabelHidden={false}
            formatValue={(v) => v.toFixed(2)}
            valueDisplay="text"
            data-testid="gfx-key-intensity"
            onCommit={(intensity) =>
              patchGraphics({ lighting: { keyLight: { intensity } } }, 'Set key intensity')
            }
          />
          <Slider
            label="Key inclination"
            value={keyAngles.inclination}
            min={15}
            max={165}
            step={5}
            isLabelHidden={false}
            formatValue={(v) => `${Math.round(v)}°`}
            valueDisplay="text"
            data-testid="gfx-key-inclination"
            onCommit={(inclination) => {
              const next = lightSettingFromAngles(
                { inclination, azimuth: keyAngles.azimuth },
                keyLight.intensity,
                keyLight.color,
              );
              patchGraphics({ lighting: { keyLight: { direction: next.direction } } }, 'Set key inclination');
            }}
          />
          <Slider
            label="Key azimuth"
            value={keyAngles.azimuth}
            min={0}
            max={360}
            step={10}
            isLabelHidden={false}
            formatValue={(v) => `${Math.round(v)}°`}
            valueDisplay="text"
            data-testid="gfx-key-azimuth"
            onCommit={(azimuth) => {
              const next = lightSettingFromAngles(
                { inclination: keyAngles.inclination, azimuth },
                keyLight.intensity,
                keyLight.color,
              );
              patchGraphics({ lighting: { keyLight: { direction: next.direction } } }, 'Set key azimuth');
            }}
          />
        </fieldset>

        <fieldset className="ms-gfx-section gfx-section" data-testid="gfx-effects-section">
          <legend className="ms-field__label gfx-legend">Effects</legend>
          <Switch
            label="Ambient occlusion"
            value={ao.enabled}
            isLabelHidden={false}
            data-testid="gfx-ao-toggle"
            onChange={(enabled) =>
              patchGraphics({ effects: { ambientOcclusion: { enabled } } }, 'Toggle AO')
            }
          />
          <div className={`gfx-sub-control${ao.enabled ? ' is-enabled' : ''}`}>
            <Slider
              label="AO radius"
              value={ao.radius}
              min={3}
              max={8}
              step={0.5}
              isLabelHidden={false}
              isDisabled={!ao.enabled}
              formatValue={(v) => v.toFixed(1)}
              valueDisplay="text"
              data-testid="gfx-ao-radius"
              onCommit={(radius) =>
                patchGraphics({ effects: { ambientOcclusion: { radius } } }, 'Set AO radius')
              }
            />
          </div>
          <Switch
            label="Directional shadow"
            value={shadow.enabled}
            isLabelHidden={false}
            data-testid="gfx-shadow-toggle"
            onChange={(enabled) =>
              patchGraphics({ effects: { shadow: { enabled } } }, 'Toggle shadow')
            }
          />
          <Switch
            label="Depth fog"
            value={fog.enabled}
            isLabelHidden={false}
            data-testid="gfx-fog-toggle"
            onChange={(enabled) => patchGraphics({ effects: { fog: { enabled } } }, 'Toggle fog')}
          />
          <div className={`gfx-sub-control${fog.enabled ? ' is-enabled' : ''}`}>
            <Slider
              label="Fog strength"
              value={fog.strength}
              min={65}
              max={100}
              step={5}
              isLabelHidden={false}
              isDisabled={!fog.enabled}
              formatValue={(v) => String(v)}
              valueDisplay="text"
              data-testid="gfx-fog-strength"
              onCommit={(strength) =>
                patchGraphics({ effects: { fog: { strength } } }, 'Set fog strength')
              }
            />
          </div>
          <Switch
            label="Depth of field"
            value={dof.enabled}
            isLabelHidden={false}
            data-testid="gfx-dof-toggle"
            onChange={(enabled) =>
              patchGraphics({ effects: { depthOfField: { enabled } } }, 'Toggle depth of field')
            }
          />
          <Selector
            label="Antialiasing"
            isLabelHidden={false}
            options={[
              { value: 'default', label: 'Default (SMAA)' },
              { value: 'off', label: 'Off' },
              { value: 'high', label: 'High (FXAA)' },
            ]}
            value={graphics.effects.antialiasing}
            data-testid="gfx-antialiasing"
            onChange={(next) =>
              patchGraphics(
                { effects: { antialiasing: next as GraphicsAntialiasing } },
                'Set antialiasing',
              )
            }
          />
        </fieldset>

        <Collapsible
          trigger={
            <span className="gfx-collapsible-trigger">
              Legacy presets
              <span className="gfx-count-chip">{LEGACY_GRAPHICS_PRESETS.length}</span>
            </span>
          }
          defaultIsOpen
          data-testid="legacy-preset-section"
        >
          <div className="ms-lighting-list gfx-legacy-grid" role="radiogroup" aria-label="Legacy presets">
            {LEGACY_GRAPHICS_PRESETS.map((preset) => {
              const active = activePresetId === preset.id;
              return (
                <Button
                  key={preset.id}
                  variant="secondary"
                  role="radio"
                  aria-checked={active}
                  className={`ms-gfx-preset-btn gfx-legacy-card${active ? ' is-active' : ''}`}
                  data-lighting-preset={preset.id}
                  title={preset.description}
                  label={preset.name}
                  onClick={() => chooseLegacy(preset.id)}
                />
              );
            })}
          </div>
        </Collapsible>

        <section className="ms-gfx-section gfx-section" aria-labelledby="lighting-bg-label">
          <span className="ms-field__label" id="lighting-bg-label">
            Background
          </span>
          <div className="gfx-bg-row" role="group" aria-labelledby="lighting-bg-label">
            <Button
              variant="secondary"
              className={`gfx-bg-white-btn${backgroundNorm === 'white' ? ' is-active' : ''}`}
              aria-pressed={backgroundNorm === 'white'}
              data-lighting-bg="white"
              label="White"
              onClick={() => {
                setHexError(null);
                void safeCall(() => studioApi.setBackground('white'), 'Set background');
              }}
            />
            <input
              type="color"
              className="gfx-bg-picker"
              aria-label="Background color swatch"
              title="Pick background color"
              value={toPickerHex(hexDraft, '#ffffff')}
              onChange={(e) => {
                const next = e.target.value;
                setHexDraft(next);
                setHexError(null);
                void safeCall(() => studioApi.setBackground(next), 'Set background');
              }}
            />
            <div className="gfx-bg-hex-field">
              <TextInput
                label="Custom color"
                isLabelHidden={false}
                id="lighting-hex"
                data-testid="lighting-hex"
                value={hexDraft}
                placeholder="#ffffff"
                onChange={(value) => {
                  setHexDraft(value);
                  setHexError(null);
                }}
                onEnter={applyHex}
              />
            </div>
          </div>
          <div className="gfx-hex-actions">
            <Button
              variant="secondary"
              label="Apply"
              data-testid="lighting-hex-apply"
              className="gfx-hex-apply"
              onClick={applyHex}
            />
          </div>
          {hexError ? (
            <p className="ms-error-text" role="alert" data-testid="lighting-hex-error">
              {hexError}
            </p>
          ) : null}
        </section>

        <div className="gfx-reset-row">
          <Button
            variant="ghost"
            className="ms-tool-panel__reset gfx-reset-btn"
            label="Reset to Classic · white"
            icon={<RotateCcw size={14} strokeWidth={1.6} aria-hidden="true" />}
            data-testid="graphics-reset"
            onClick={resetLighting}
          />
        </div>
      </div>
    </ToolPanel>
  );
}
