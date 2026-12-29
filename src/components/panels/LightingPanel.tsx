import { Sun } from 'lucide-react';
import { useEffect, useState } from 'react';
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
  SegmentedControl,
  SegmentedControlItem,
  Selector,
  Slider,
  Switch,
  TextInput,
} from '@/components/ui';
import { ToolPanel } from './ToolPanel';

const MIN_FOV_DEG = Math.ceil((MIN_CAMERA_FOV_RADIANS * 180) / Math.PI);
const MAX_FOV_DEG = Math.floor((MAX_CAMERA_FOV_RADIANS * 180) / Math.PI);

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
              const accessibleLabel = `${preset.name} ChimeraX ${preset.compatibility}`;
              return (
                <Button
                  key={preset.id}
                  variant={active ? 'primary' : 'secondary'}
                  role="radio"
                  aria-checked={active}
                  className={`ms-gfx-preset-btn${active ? ' is-active' : ''}`}
                  data-chimerax-preset={preset.id}
                  data-graphics-preset={preset.id}
                  data-testid={`graphics-preset-${preset.id}`}
                  title={preset.description}
                  label={accessibleLabel}
                  onClick={() => chooseChimerax(preset.id)}
                >
                  <span className="ms-gfx-preset-btn__inner">
                    <span>{preset.name} ChimeraX ({preset.compatibility})</span>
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
                </Button>
              );
            })}
          </div>
          {activeChimerax ? (
            <p className="ms-gfx-note" data-testid="active-preset-note">
              {activeChimerax.warnings[0] ?? activeChimerax.description}
            </p>
          ) : null}
        </div>

        <fieldset className="ms-gfx-section" data-testid="silhouette-section">
          <legend className="ms-field__label">Silhouette</legend>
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

        <fieldset className="ms-gfx-section" data-testid="gfx-camera-section">
          <legend className="ms-field__label">Projection</legend>
          <SegmentedControl
            label="Camera projection"
            value={cameraMode ?? graphics.camera.projection}
            onChange={(next) => {
              const projection = next === 'orthographic' ? 'orthographic' : 'perspective';
              patchGraphics({ camera: { projection } }, 'Set camera projection');
            }}
          >
            <SegmentedControlItem
              value="perspective"
              label="Perspective"
              data-testid="graphics-projection-perspective"
            />
            <SegmentedControlItem
              value="orthographic"
              label="Orthographic"
              data-testid="graphics-projection-orthographic"
            />
          </SegmentedControl>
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

        <fieldset className="ms-gfx-section" data-testid="gfx-lighting-section">
          <legend className="ms-field__label">Fine lighting</legend>
          <Slider
            label="Ambient intensity"
            value={graphics.lighting.ambientIntensity}
            min={0}
            max={1.5}
            step={0.05}
            formatValue={(v) => v.toFixed(2)}
            valueDisplay="text"
            data-testid="gfx-ambient-intensity"
            onCommit={(ambientIntensity) =>
              patchGraphics({ lighting: { ambientIntensity } }, 'Set ambient intensity')
            }
          />
          <Slider
            label="Key light intensity"
            value={keyLight.intensity}
            min={0}
            max={1.5}
            step={0.05}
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

        <fieldset className="ms-gfx-section" data-testid="gfx-effects-section">
          <legend className="ms-field__label">Effects</legend>
          <Switch
            label="Ambient occlusion"
            value={ao.enabled}
            isLabelHidden={false}
            data-testid="gfx-ao-toggle"
            onChange={(enabled) =>
              patchGraphics({ effects: { ambientOcclusion: { enabled } } }, 'Toggle AO')
            }
          />
          <Slider
            label="AO radius"
            value={ao.radius}
            min={3}
            max={8}
            step={0.5}
            isDisabled={!ao.enabled}
            formatValue={(v) => v.toFixed(1)}
            valueDisplay="text"
            data-testid="gfx-ao-radius"
            onCommit={(radius) =>
              patchGraphics({ effects: { ambientOcclusion: { radius } } }, 'Set AO radius')
            }
          />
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
          <Slider
            label="Fog strength"
            value={fog.strength}
            min={65}
            max={100}
            step={5}
            isDisabled={!fog.enabled}
            formatValue={(v) => String(v)}
            valueDisplay="text"
            data-testid="gfx-fog-strength"
            onCommit={(strength) =>
              patchGraphics({ effects: { fog: { strength } } }, 'Set fog strength')
            }
          />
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

        <Collapsible trigger="Legacy presets" defaultIsOpen data-testid="legacy-preset-section">
          <div className="ms-lighting-list" role="radiogroup" aria-label="Legacy presets">
            {LEGACY_GRAPHICS_PRESETS.map((preset) => {
              const active = activePresetId === preset.id;
              return (
                <Button
                  key={preset.id}
                  variant={active ? 'primary' : 'secondary'}
                  role="radio"
                  aria-checked={active}
                  className="ms-gfx-preset-btn"
                  data-lighting-preset={preset.id}
                  title={preset.description}
                  label={preset.name}
                  onClick={() => chooseLegacy(preset.id)}
                />
              );
            })}
          </div>
        </Collapsible>

        <div className="ms-field">
          <span className="ms-field__label" id="lighting-bg-label">
            Background
          </span>
          <div className="ms-bg-grid" role="group" aria-labelledby="lighting-bg-label">
            <Button
              variant={backgroundNorm === 'white' ? 'primary' : 'secondary'}
              className={backgroundNorm === 'white' ? 'is-active' : undefined}
              aria-pressed={backgroundNorm === 'white'}
              data-lighting-bg="white"
              label="White"
              onClick={() => {
                setHexError(null);
                void safeCall(() => studioApi.setBackground('white'), 'Set background');
              }}
            />
          </div>
        </div>

        <div className="ms-field">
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
          <Button label="Apply" onClick={applyHex} data-testid="lighting-hex-apply" />
          {hexError ? (
            <p className="ms-error-text" role="alert" data-testid="lighting-hex-error">
              {hexError}
            </p>
          ) : null}
        </div>

        <Button
          variant="ghost"
          className="ms-tool-panel__reset"
          label="Reset to Classic · white"
          data-testid="graphics-reset"
          onClick={resetLighting}
        />
      </div>
    </ToolPanel>
  );
}
