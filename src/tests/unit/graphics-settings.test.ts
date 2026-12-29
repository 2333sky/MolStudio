import { describe, expect, it, vi } from 'vitest';
import {
  GRAPHICS_PRESET_SOURCES,
  MIN_VERIFIED_FOG_INTENSITY,
  backgroundToHex,
  cloneGraphicsSettings,
  defaultGraphicsSettings,
  legacyLightingToGraphicsSettings,
  lightAnglesFromSetting,
  lightSettingFromAngles,
  mergeGraphicsSettingsPatch,
  normalizeGraphicsSettings,
  syncGraphicsWithViewSettings,
  type GraphicsPresetSource,
  type GraphicsSettingsV1,
} from '@/domain/graphicsSettings';
import {
  CHIMERAX_PRESETS,
  GRAPHICS_PRESET_CATALOG,
  LEGACY_GRAPHICS_PRESETS,
  applyGraphicsPreset,
  findGraphicsPreset,
  getPresetOwnedPaths,
  isPresetModified,
} from '@/graphics/presets';
import { applyGraphicsToCanvasDraft } from '@/graphics/molstarProps';
import {
  UNVERIFIED_OR_UNEXPOSED_CONTROLS,
  VERIFIED_GRAPHICS_CONTROLS,
  getGraphicsCapabilities,
  getUnsupportedFeatureWarnings,
} from '@/graphics/capabilities';
import { MolstarAdapter } from '@/engine/molstarAdapter';
import { emptyDomain } from '@/domain/state';
import {
  canonicalSceneGraphics,
  parseSceneFile,
  sceneFileChecksum,
  serializeSceneFile,
} from '@/domain/scenes';
import {
  PROJECT_SCHEMA_VERSION,
  buildDomainFromProject,
  parseProjectJson,
  serializeProject,
} from '@/persistence/project';
import { StudioSession } from '@/stores/session';

function makeCanvasDraft() {
  const calls: any[] = [];
  const props: Record<string, any> = {
    renderer: {},
    postprocessing: { background: { variant: { name: 'off', params: {} } } },
  };
  const canvas3d = {
    props,
    setProps: vi.fn((mutate: (draft: any) => void) => {
      mutate(props);
      calls.push(JSON.parse(JSON.stringify(props)));
    }),
  };
  return { canvas3d, props, calls };
}

function applyViaMockSetProps(settings: GraphicsSettingsV1, hex?: string) {
  const mock = makeCanvasDraft();
  mock.canvas3d.setProps((draft: any) => {
    applyGraphicsToCanvasDraft(draft, settings, hex);
  });
  expect(mock.canvas3d.setProps).toHaveBeenCalledTimes(1);
  return mock.props;
}

function hasUndefinedDeep(value: unknown): boolean {
  if (value === undefined) return true;
  if (Array.isArray(value)) return value.some(hasUndefinedDeep);
  if (value && typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).some(hasUndefinedDeep);
  }
  return false;
}

describe('normalizeGraphicsSettings (GraphicsSettingsV1)', () => {
  it('is deterministic, version 1, finite and undefined-free on malformed inputs', () => {
    const malformedInputs: unknown[] = [
      null,
      undefined,
      42,
      'flat',
      [],
      {
        version: 99,
        preset: { id: '  chimerax-soft  ', source: 'unknown-source' },
        lighting: {
          model: 'not-a-model',
          ambientIntensity: Number.NaN,
          ambientColor: 'chartreuse',
          exposure: Infinity,
          keyLight: { intensity: -4, direction: [0, 0, 0], color: '#ZZZZZZ' },
          fillLight: { intensity: Number.POSITIVE_INFINITY, direction: 'bad' },
        },
        material: { specular: 3 },
        effects: {
          ambientOcclusion: { enabled: 'yes', radius: -3, bias: 99 },
          shadow: { enabled: true, steps: 0.2, maxDistance: -10, tolerance: 50 },
          outline: { enabled: true, scale: 8, threshold: 5, color: 'bad' },
          fog: { enabled: true, strength: 12 },
          depthOfField: { enabled: 'true' },
          antialiasing: 'msaa16',
        },
        background: { color: '#12', gradient: { top: '#fff', bottom: 'nope' } },
        camera: { projection: 'isometric' },
        output: { mode: 'raytraced', samples: -5 },
      },
      { lighting: { keyLight: { direction: [1, 0, 0] } } },
    ];
    for (const input of malformedInputs) {
      const a = normalizeGraphicsSettings(input);
      const b = normalizeGraphicsSettings(input);
      expect(a.version).toBe(1);
      expect(a).toEqual(b);
      expect(normalizeGraphicsSettings(a)).toEqual(a);
      expect(hasUndefinedDeep(a)).toBe(false);
      expect(Number.isFinite(a.lighting.ambientIntensity)).toBe(true);
      expect(Number.isFinite(a.effects.ambientOcclusion.radius)).toBe(true);
      expect(a.effects.shadow.steps).toBeGreaterThanOrEqual(1);
      expect(a.effects.outline.scale).toBeGreaterThanOrEqual(1);
      expect(a.effects.outline.scale).toBeLessThanOrEqual(2);
      expect(a.effects.fog.strength).toBeGreaterThanOrEqual(MIN_VERIFIED_FOG_INTENSITY);
      expect(a.material).toEqual({});
    }
    const weird = normalizeGraphicsSettings(malformedInputs[5]);
    expect(weird.lighting.model).toBe('classic');
    expect(weird.lighting.ambientIntensity).toBe(0.4);
    expect(weird.lighting.fillLight).toEqual({ intensity: 0, direction: [0, 0, -1], color: '#ffffff' });
    expect(normalizeGraphicsSettings({ lighting: { fillLight: 'bad' } }).lighting.fillLight).toBeUndefined();
    expect(weird.effects.antialiasing).toBe('default');
    expect(weird.effects.fog.strength).toBe(MIN_VERIFIED_FOG_INTENSITY);
    expect(weird.effects.outline.scale).toBe(2);
    expect(weird.background.gradient).toBeUndefined();
    expect(weird.camera.projection).toBe('perspective');
  });

  it('migrates legacy LightingSettings shape directly and keeps backgroundToHex consistent', () => {
    const migrated = normalizeGraphicsSettings({ preset: 'flat', background: '#ABC' });
    expect(migrated.preset).toEqual({ id: 'flat', source: 'molstudio' });
    expect(migrated.lighting.ambientIntensity).toBe(0.9);
    expect(migrated.background.color).toBe('#aabbcc');
    expect(backgroundToHex('dark')).toBe('#ffffff');
    expect(backgroundToHex('white')).toBe('#ffffff');
    expect(backgroundToHex('#101418')).toBe('#101418');
  });

  it('merges nested patches deterministically without mutating inputs', () => {
    const base = defaultGraphicsSettings();
    const snapshot = cloneGraphicsSettings(base);
    const next = mergeGraphicsSettingsPatch(base, {
      lighting: { keyLight: { intensity: 0.95 } },
      effects: { outline: { enabled: true } },
    });
    expect(base).toEqual(snapshot);
    expect(next.lighting.keyLight.intensity).toBe(0.95);
    expect(next.lighting.keyLight.color).toBe('#ffffff');
    expect(next.effects.outline.enabled).toBe(true);
    expect(next.preset).toEqual(base.preset);
  });
});

describe('graphics preset catalog metadata (§9.2, §9.9)', () => {
  it('ships exactly the 6 ChimeraX presets with complete metadata and no PyMOL presets', () => {
    expect(CHIMERAX_PRESETS).toHaveLength(6);
    expect(CHIMERAX_PRESETS.map((p) => p.name)).toEqual(['Default', 'Simple', 'Full', 'Soft', 'Gentle', 'Flat']);
    expect(CHIMERAX_PRESETS.map((p) => p.id)).toEqual([
      'chimerax-default',
      'chimerax-simple',
      'chimerax-full',
      'chimerax-soft',
      'chimerax-gentle',
      'chimerax-flat',
    ]);
    const allowedSources: GraphicsPresetSource[] = ['chimerax', 'molstar', 'pymol', 'molstudio'];
    expect([...GRAPHICS_PRESET_SOURCES].sort()).toEqual([...allowedSources].sort());
    for (const p of CHIMERAX_PRESETS) {
      expect(p.source).toBe('chimerax');
      expect(p.category).toBe('lighting');
      expect(p.refURL).toMatch(/^https:\/\//);
      expect(p.sourceVersion.length).toBeGreaterThan(0);
      expect(Object.keys(p.sourceSettings).length).toBeGreaterThan(3);
      expect(['native', 'approximate', 'partial', 'export-only']).toContain(p.compatibility);
      expect(Array.isArray(p.unsupportedFields)).toBe(true);
      expect(p.unsupportedFields.length).toBeGreaterThan(0);
      expect(Array.isArray(p.warnings)).toBe(true);
      expect(p.warnings.length).toBeGreaterThan(0);
      expect(p.patch).toBeTypeOf('object');
      expect(p.ownedFields.length).toBeGreaterThan(0);
      expect(p.legacy).toBeUndefined();
    }
    expect(GRAPHICS_PRESET_CATALOG.filter((p) => p.source === 'pymol')).toHaveLength(0);
    expect(LEGACY_GRAPHICS_PRESETS.map((p) => p.id)).toEqual([
      'classic',
      'flat',
      'outline',
      'soft-shadows',
      'publication',
    ]);
    expect(LEGACY_GRAPHICS_PRESETS.every((p) => p.legacy === true)).toBe(true);
  });

  it('owns only lighting/depth-jump fields for ChimeraX presets (never silhouette color/scale, background or camera)', () => {
    const ambientOnly = ['chimerax-soft', 'chimerax-gentle', 'chimerax-flat'];
    for (const p of CHIMERAX_PRESETS) {
      const paths = getPresetOwnedPaths(p);
      expect(paths).not.toContain('effects.outline');
      expect(paths).not.toContain('effects.outline.color');
      expect(paths).not.toContain('effects.outline.scale');
      expect(paths).toContain('effects.outline.threshold');
      expect(paths.every((path) => !path.startsWith('background') && !path.startsWith('camera'))).toBe(true);
      if (ambientOnly.includes(p.id)) expect(paths).not.toContain('lighting.fillLight');
      else expect(paths).toContain('lighting.fillLight');
      // Only ChimeraX `lighting flat` owns sil.enabled upstream.
      if (p.id === 'chimerax-flat') expect(paths).toContain('effects.outline.enabled');
      else expect(paths).not.toContain('effects.outline.enabled');
    }
  });
});

describe('applyGraphicsPreset & isPresetModified', () => {
  it('is idempotent and resets owned fields deterministically across sequences', () => {
    for (const preset of CHIMERAX_PRESETS) {
      const base = mergeGraphicsSettingsPatch(defaultGraphicsSettings(), {
        effects: {
          ambientOcclusion: { enabled: true, radius: 8, bias: 2 },
          shadow: { enabled: true, steps: 32, maxDistance: 20, tolerance: 1 },
          fog: { enabled: true, strength: 90 },
          outline: { enabled: true, color: '#123456' },
        },
      });
      const applied = applyGraphicsPreset(base, preset);
      const twice = applyGraphicsPreset(applied, preset);
      expect(twice).toEqual(applied);
      expect(isPresetModified(applied, preset)).toBe(false);
      expect(applied.preset).toEqual({ id: preset.id, source: 'chimerax' });
    }
    // Switching Simple -> Soft switches to ambient-only lighting: Canvas3D emits only a zero-intensity key light (no fill light).
    const simple = applyGraphicsPreset(defaultGraphicsSettings(), 'chimerax-simple');
    expect(simple.lighting.fillLight).toBeDefined();
    const soft = applyGraphicsPreset(simple, 'chimerax-soft');
    expect(soft.lighting.model).toBe('ambient-only');
    expect(soft.lighting.keyLight.intensity).toBe(0);
    const softDraft = applyViaMockSetProps(soft);
    expect(softDraft.renderer.light).toHaveLength(1);
    expect(softDraft.renderer.light[0].intensity).toBe(0);
    expect(soft.effects.fog.enabled).toBe(false);
    expect(soft.effects.shadow.enabled).toBe(false);
    expect(isPresetModified(simple, 'chimerax-simple')).toBe(false);
    expect(isPresetModified(simple, 'chimerax-soft')).toBe(true);
  });

  it('preserves independent Silhouette (except Flat), background and camera projection and flags only owned changes', () => {
    const customized = mergeGraphicsSettingsPatch(defaultGraphicsSettings(), {
      background: { color: '#101418' },
      camera: { projection: 'orthographic' },
      effects: { outline: { enabled: false, color: '#222222', scale: 1.5 } },
    });
    for (const preset of CHIMERAX_PRESETS) {
      const next = applyGraphicsPreset(customized, preset);
      expect(next.background.color).toBe('#101418');
      expect(next.camera.projection).toBe('orthographic');
      if (preset.id === 'chimerax-flat') {
        // ChimeraX `lighting flat` is the sole preset that enables silhouettes (threshold 0.11).
        expect(next.effects.outline).toEqual({ ...customized.effects.outline, enabled: true, threshold: 0.11 });
      } else {
        expect(next.effects.outline).toEqual(customized.effects.outline);
      }
      expect(isPresetModified(next, preset)).toBe(false);

      // Non-owned changes do not mark Modified (outline color is never owned).
      const nonOwnedChange = mergeGraphicsSettingsPatch(next, {
        effects: { outline: { color: '#333333' } },
        background: { color: '#202830' },
        camera: { projection: next.camera.projection === 'orthographic' ? 'perspective' : 'orthographic' },
      });
      expect(isPresetModified(nonOwnedChange, preset)).toBe(false);

      if (preset.id !== 'chimerax-flat') {
        const toggledSilhouette = mergeGraphicsSettingsPatch(next, {
          effects: { outline: { enabled: !next.effects.outline.enabled } },
        });
        expect(isPresetModified(toggledSilhouette, preset)).toBe(false);
      } else {
        const toggledSilhouette = mergeGraphicsSettingsPatch(next, {
          effects: { outline: { enabled: false } },
        });
        expect(isPresetModified(toggledSilhouette, preset)).toBe(true);
      }

      // Owned change marks Modified; re-applying clears it.
      const tweaked = mergeGraphicsSettingsPatch(next, {
        lighting: { ambientIntensity: next.lighting.ambientIntensity + 0.05 },
      });
      expect(isPresetModified(tweaked, preset)).toBe(true);
      expect(isPresetModified(applyGraphicsPreset(tweaked, preset), preset)).toBe(false);
    }
  });

  it('finds presets by id or ChimeraX name and throws on unknown id in apply', () => {
    expect(findGraphicsPreset('Simple')?.id).toBe('chimerax-simple');
    expect(findGraphicsPreset('CHIMERAX-FLAT')?.id).toBe('chimerax-flat');
    expect(findGraphicsPreset('nope')).toBeUndefined();
    expect(() => applyGraphicsPreset(defaultGraphicsSettings(), 'nope')).toThrow(/Unknown graphics preset/);
  });
});

describe('Mol* Canvas3D props mapping (legacy parity + complete params)', () => {
  it('reproduces exact legacy canvas3d params minus no-op interiorDarkening', () => {
    const expectedAmbient: Record<string, number> = {
      classic: 0.4,
      flat: 0.9,
      outline: 0.4,
      'soft-shadows': 0.4,
      publication: 0.55,
    };
    for (const presetId of ['classic', 'flat', 'outline', 'soft-shadows', 'publication'] as const) {
      const legacy = legacyLightingToGraphicsSettings({ preset: presetId, background: '#ffffff' });
      const draft = applyViaMockSetProps(legacy);
      expect(draft.renderer.ambientIntensity).toBe(expectedAmbient[presetId]);
      expect(draft.renderer.light).toHaveLength(1);
      expect(draft.renderer.light[0]).toEqual({
        inclination: 150,
        azimuth: 320,
        color: 0xffffff,
        intensity: 0.6,
      });
      expect(draft.renderer.exposure).toBe(1);
      expect('interiorDarkening' in draft.renderer).toBe(false);
      expect(draft.postprocessing.bloom).toEqual({ name: 'off', params: {} });
      expect(draft.postprocessing.outline).toEqual(
        presetId === 'outline' || presetId === 'publication'
          ? {
              name: 'on',
              params: { scale: 1, threshold: 0.33, color: 0x000000, includeTransparent: false },
            }
          : { name: 'off', params: {} },
      );
      expect(draft.postprocessing.shadow).toEqual(
        presetId === 'soft-shadows' || presetId === 'publication'
          ? { name: 'on', params: { steps: 16, maxDistance: 10, tolerance: 0.8 } }
          : { name: 'off', params: {} },
      );
      expect(draft.postprocessing.occlusion).toEqual(
        presetId === 'publication'
          ? {
              name: 'on',
              params: {
                samples: 32,
                multiScale: { name: 'off', params: {} },
                radius: 5,
                bias: 1.1,
                blurKernelSize: 15,
                blurDepthBias: 0.5,
                resolutionScale: 1,
                color: 0x000000,
                transparentThreshold: 0.4,
              },
            }
          : { name: 'off', params: {} },
      );
      expect(draft.postprocessing.background.variant.params.topColor).toBe(0xffffff);
      expect(draft.renderer.backgroundColor).toBe(0xffffff);
    }
  });

  it('maps ChimeraX multi-light presets to 2 complete light objects and respects silhouette override', () => {
    const def = applyViaMockSetProps(applyGraphicsPreset(defaultGraphicsSettings(), 'chimerax-default'));
    expect(def.renderer.light).toHaveLength(2);
    expect(def.renderer.light[0].inclination).toBeCloseTo(54.7356, 2);
    expect(def.renderer.light[0].azimuth).toBeCloseTo(135, 4);
    expect(def.renderer.light[0].intensity).toBe(1);
    expect(def.renderer.light[1].intensity).toBe(0.5);

    // `lighting simple` keeps current key direction (150/320 from Classic) and sets key 1 / fill 0.5.
    const simple = applyGraphicsPreset(defaultGraphicsSettings(), 'chimerax-simple');
    const draft = applyViaMockSetProps(simple, '#101418');
    expect(draft.renderer.light).toHaveLength(2);
    expect(draft.renderer.light[0].inclination).toBeCloseTo(150, 2);
    expect(draft.renderer.light[0].azimuth).toBeCloseTo(320, 2);
    expect(draft.renderer.light[0].intensity).toBe(1);
    expect(draft.renderer.light[1].intensity).toBe(0.5);
    expect(draft.renderer.backgroundColor).toBe(0x101418);
    expect(draft.postprocessing.outline).toEqual({ name: 'off', params: {} });

    const withSilhouette = mergeGraphicsSettingsPatch(simple, {
      effects: { outline: { enabled: true, color: '#112233' } },
    });
    const draft2 = applyViaMockSetProps(withSilhouette);
    expect(draft2.postprocessing.outline).toEqual({
      name: 'on',
      params: { scale: 1, threshold: 0.33, color: 0x112233, includeTransparent: false },
    });
    // Every ChimeraX preset writes complete AO/shadow sub-schemas (never partial params).
    for (const preset of CHIMERAX_PRESETS) {
      const p = applyViaMockSetProps(applyGraphicsPreset(simple, preset));
      for (const key of ['occlusion', 'shadow', 'outline', 'dof', 'antialiasing', 'bloom'] as const) {
        expect(p.postprocessing[key]).toHaveProperty('name');
        expect(p.postprocessing[key]).toHaveProperty('params');
      }
      expect(p.cameraFog).toEqual({ name: 'off', params: {} });
      expect('interiorDarkening' in p.renderer).toBe(false);
    }
  });

  it('converts direction vectors and E0 light angles consistently', () => {
    const def = legacyLightingToGraphicsSettings({ preset: 'classic', background: 'white' });
    const angles = lightAnglesFromSetting(def.lighting.keyLight);
    expect(angles).toEqual({ inclination: 150, azimuth: 320 });
    const back = lightSettingFromAngles(angles, 0.6);
    expect(back.direction).toEqual(def.lighting.keyLight.direction);
  });
});

describe('scene file, project and session round-trips', () => {
  it('round-trips GraphicsSettingsV1 in scene files with valid checksums and detects tampering', () => {
    const state = emptyDomain();
    state.lighting = { preset: 'classic', background: '#101418' };
    state.graphics = applyGraphicsPreset(state.graphics, 'chimerax-full');
    state.graphics = mergeGraphicsSettingsPatch(state.graphics, {
      effects: { outline: { enabled: true, color: '#223344' } },
      background: { color: '#101418' },
    });
    const scene = {
      id: 'scn-1',
      name: 'full-scene',
      createdAt: '2026-01-01T00:00:00.000Z',
      camera: null,
      cameraMode: 'perspective' as const,
      clipping: { enabled: false, mode: 'slab' as const, near: 5, far: 15 },
      stickRadius: 0.2,
      lighting: { ...state.lighting },
      graphics: canonicalSceneGraphics(state.graphics, state.lighting, 'perspective'),
      objects: {},
    };
    const text = serializeSceneFile(scene, [], '2026-01-02T00:00:00.000Z');
    const parsed = parseSceneFile(text);
    expect(parsed.scene.graphics).toEqual(scene.graphics);
    expect(parsed.scene.lighting).toEqual({ preset: 'classic', background: '#101418' });
    expect(parsed.scene.graphics?.preset).toEqual({ id: 'chimerax-full', source: 'chimerax' });

    const tampered = JSON.parse(text);
    tampered.scene.graphics.lighting.ambientIntensity = 1.9;
    expect(() => parseSceneFile(JSON.stringify(tampered))).toThrow(/checksum mismatch/i);
  });

  it('loads legacy scene files without graphics (legacy checksum) and migrates from lighting', () => {
    const state = emptyDomain();
    state.lighting = { preset: 'outline', background: '#e2e8f0' };
    const fullScene = {
      id: 'scn-old',
      name: 'legacy-scene',
      createdAt: '2025-05-01T00:00:00.000Z',
      camera: null,
      cameraMode: 'orthographic' as const,
      clipping: { enabled: true, mode: 'slab' as const, near: 4, far: 16 },
      stickRadius: 0.2,
      lighting: { ...state.lighting },
      graphics: canonicalSceneGraphics(undefined, state.lighting, 'orthographic'),
      objects: {},
    };
    const { graphics: _omit, ...legacyScene } = fullScene;
    const payload = {
      format: 'molstudio-scene' as const,
      version: 1 as const,
      exportedAt: '2025-05-02T00:00:00.000Z',
      scene: legacyScene,
      objects: [],
    };
    const legacyFile = { ...payload, checksum: sceneFileChecksum(payload) };
    const parsed = parseSceneFile(JSON.stringify(legacyFile));
    expect(parsed.scene.lighting).toEqual(state.lighting);
    expect(parsed.scene.graphics).toBeDefined();
    expect(parsed.scene.graphics?.version).toBe(1);
    expect(parsed.scene.graphics?.effects.outline.enabled).toBe(true);
    expect(parsed.scene.graphics?.background.color).toBe('#e2e8f0');
    expect(parsed.scene.graphics?.camera.projection).toBe('orthographic');
  });

  it('round-trips graphics through ProjectFile without changing schemaVersion or legacy lighting shape', () => {
    const state = emptyDomain();
    state.lighting = { preset: 'classic', background: '#101418' };
    state.cameraMode = 'orthographic';
    state.graphics = applyGraphicsPreset(state.graphics, 'chimerax-full');
    state.graphics = mergeGraphicsSettingsPatch(state.graphics, {
      effects: { outline: { enabled: true } },
      background: { color: '#101418' },
      camera: { projection: 'orthographic' },
    });
    const defaultProfile = parseProjectJson(
      JSON.stringify({
        format: 'molstudio-project',
        schemaVersion: 1,
        objects: [],
        selections: [],
        measurements: [],
        results: [],
        overlays: [],
      }),
    ).profile;
    const project = serializeProject(state, { profile: defaultProfile });
    expect(project.schemaVersion).toBe(PROJECT_SCHEMA_VERSION);
    expect(project.lighting).toEqual({ preset: 'classic', background: '#101418' });
    const text = JSON.stringify(project);
    const parsed = parseProjectJson(text);
    const rebuilt = buildDomainFromProject(parsed, []);
    expect(rebuilt.state.graphics).toEqual(state.graphics);
    expect(rebuilt.state.lighting).toEqual(state.lighting);
    expect(rebuilt.state.cameraMode).toBe('orthographic');

    // Legacy project JSON without `graphics` migrates from legacy lighting.
    const legacyRaw = JSON.parse(text);
    delete legacyRaw.graphics;
    legacyRaw.lighting = { preset: 'publication', background: '#ffffff' };
    legacyRaw.cameraMode = 'perspective';
    const legacyParsed = parseProjectJson(JSON.stringify(legacyRaw));
    expect(legacyParsed.schemaVersion).toBe(1);
    const legacyBuilt = buildDomainFromProject(legacyParsed, []);
    expect(legacyBuilt.state.graphics.lighting.ambientIntensity).toBe(0.55);
    expect(legacyBuilt.state.graphics.effects.outline.enabled).toBe(true);
    expect(legacyBuilt.state.lighting).toEqual({ preset: 'publication', background: '#ffffff' });
  });

  it('round-trips scene capture/recall and project serialization in a real StudioSession', async () => {
    const session = new StudioSession();
    session.applyGraphicsPreset('chimerax-soft');
    session.updateGraphicsSettings({
      effects: { outline: { enabled: true, color: '#334455' } },
      background: { color: '#101418' },
    });
    expect(session.getView().graphics.preset).toEqual({ id: 'chimerax-soft', source: 'chimerax' });
    const storedGraphics = session.getView().graphics;
    const sceneId = await session.captureScene('custom-gfx');

    session.applyGraphicsPreset('chimerax-flat');
    await session.setBackground('white');
    expect(session.getView().graphics.preset?.id).toBe('chimerax-flat');
    // ChimeraX presets never touch independent Silhouette.
    expect(session.getView().graphics.effects.outline.enabled).toBe(true);
    session.updateGraphicsSettings({ effects: { outline: { enabled: false } } });
    expect(session.getView().graphics.effects.outline.enabled).toBe(false);

    await session.recallScene(sceneId);
    expect(session.getView().graphics).toEqual(storedGraphics);
    expect(session.getView().lighting).toEqual({ preset: 'classic', background: '#101418' });

    const exportedScene = session.exportSceneFile(sceneId);
    const reparsed = parseSceneFile(exportedScene);
    expect(reparsed.scene.graphics).toEqual(storedGraphics);

    const { json } = session.serializeCurrentProjectJson();
    const parsedProject = parseProjectJson(json);
    const rebuilt = buildDomainFromProject(parsedProject, []);
    expect(rebuilt.state.graphics).toEqual(storedGraphics);
  });
});

describe('adapter full-JSON fingerprint cache and context restore seam', () => {
  function setupAdapter() {
    const draft: Record<string, any> = {
      renderer: {},
      postprocessing: { background: { variant: {} } },
    };
    const setProps = vi.fn((recipe: (d: any) => void) => recipe(draft));
    const requestDraw = vi.fn();
    const adapter = new MolstarAdapter();
    (adapter as any).plugin = { canvas3d: { setProps, requestDraw } };
    (adapter as any).applyCameraProjection = () => undefined;
    return { adapter, setProps, draft, requestDraw };
  }

  it('invalidates cache on fine-grained graphics change and skips identical repeats', () => {
    const { adapter, setProps } = setupAdapter();
    (adapter as any).applyViewSettings();
    expect(setProps).toHaveBeenCalledTimes(1);
    (adapter as any).applyViewSettings();
    expect(setProps).toHaveBeenCalledTimes(1);

    // Fine control changes with the SAME preset provenance must still trigger setProps.
    const next = mergeGraphicsSettingsPatch((adapter as any).graphicsSettings, {
      lighting: { ambientIntensity: 0.45 },
    });
    (adapter as any).graphicsSettings = next;
    (adapter as any).applyViewSettings();
    expect(setProps).toHaveBeenCalledTimes(2);

    // Preset-only identity change with identical owned output params is a no-op on the canvas.
    (adapter as any).graphicsSettings = applyGraphicsPreset(next, 'chimerax-simple');
    (adapter as any).applyViewSettings();
    expect(setProps).toHaveBeenCalledTimes(3);
    (adapter as any).applyViewSettings();
    expect(setProps).toHaveBeenCalledTimes(3);
  });

  it('re-applies graphicsSettings after context-restore cache invalidation', () => {
    const { adapter, setProps, draft } = setupAdapter();
    const graphics = applyGraphicsPreset(defaultGraphicsSettings(), 'chimerax-full');
    (adapter as any).graphicsSettings = graphics;
    (adapter as any).applyViewSettings();
    expect(setProps).toHaveBeenCalledTimes(1);
    expect(draft.postprocessing.outline.name).toBe('off');

    // Simulate GPU context loss postprocessing reset: user settings must win over GPU defaults.
    draft.postprocessing.outline = { name: 'on', params: {} };
    (adapter as any).appliedViewKey = null; // same invalidation performed by the webglcontextrestored listener
    (adapter as any).applyViewSettings();
    expect(setProps).toHaveBeenCalledTimes(2);
    expect(draft.postprocessing.occlusion.name).toBe('on');
    expect(draft.postprocessing.shadow.name).toBe('on');
    expect(draft.renderer.ambientIntensity).toBe(0.8);
  });
});

describe('capabilities seam for E2/E3/E4', () => {
  it('exposes only verified non-inert controls and never banned Mol* paths', () => {
    const bannedFragments = [
      'interiorDarkening',
      'celSteps',
      'specular',
      'shininess',
      'bloom',
      'postprocessing.enabled',
      'outline.params.threshold',
      'outline.params.scale',
    ];
    for (const c of VERIFIED_GRAPHICS_CONTROLS) {
      expect(c.verified).toBe(true);
      expect(c.evidence.length).toBeGreaterThan(10);
      for (const banned of bannedFragments) {
        expect(c.molstarPath).not.toContain(banned);
      }
      if (c.min !== undefined && c.max !== undefined && c.step !== undefined && c.id === 'fogStrength') {
        expect(c.min).toBeGreaterThanOrEqual(MIN_VERIFIED_FOG_INTENSITY);
      }
    }
    expect(UNVERIFIED_OR_UNEXPOSED_CONTROLS.length).toBeGreaterThanOrEqual(5);
    const caps = getGraphicsCapabilities();
    expect(caps.features.globalMaterialSpecular).toBe(false);
    expect(caps.features.interiorDarkening).toBe(false);
    expect(caps.features.realTimeIlluminationPass).toBe(false);
    expect(getUnsupportedFeatureWarnings({ output: { rayTracing: true } }, caps)[0]).toMatch(/export-only/i);
  });
});
