/**
 * GraphicsService: graphics preset, lighting preset and custom graphics settings
 * domain state transitions. Pure dependency injection; no React or Mol* imports.
 */
import {
  backgroundToHex,
  isLegacyLightingPresetId,
  legacyLightingToGraphicsSettings,
  mergeGraphicsSettingsPatch,
  syncGraphicsWithViewSettings,
  type GraphicsSettingsPatch,
} from '../domain/graphicsSettings';
import {
  applyGraphicsPreset as applyGraphicsPresetDef,
  findGraphicsPreset,
  findLegacyGraphicsPreset,
} from './presets';
import type { DomainState } from '../domain/state';
import type { LightingPreset, ToastInfo } from '../domain/types';
import type { CommandOutcomeView } from '../domain/types';

export interface GraphicsServiceDeps {
  getDomain: () => DomainState;
  runDomainMutation: (fn: (work: DomainState) => boolean, undoable?: boolean) => boolean;
  showToast: (kind: ToastInfo['kind'], message: string) => void;
  runGuiCommand: (line: string) => Promise<CommandOutcomeView>;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  return String(error);
}

export class GraphicsService {
  private readonly deps: GraphicsServiceDeps;
  private disposed = false;

  constructor(deps: GraphicsServiceDeps) {
    this.deps = deps;
  }

  attach(): void {
    this.disposed = false;
  }

  dispose(): void {
    this.disposed = true;
  }

  setLightingPreset(preset: LightingPreset): void {
    if (this.disposed) return;
    void this.deps.runGuiCommand(`style lighting, ${preset}`).catch((error) => {
      this.deps.showToast('error', errorMessage(error));
    });
  }

  applyGraphicsPreset(id: string): void {
    if (this.disposed) return;
    const def = findGraphicsPreset(id);
    if (!def) {
      this.deps.showToast('error', `Unknown graphics preset '${id}'.`);
      return;
    }
    this.deps.runDomainMutation((work) => {
      const next = applyGraphicsPresetDef(work.graphics, def);
      const synced = syncGraphicsWithViewSettings(next, work.lighting.background, work.cameraMode);
      work.graphics = synced;
      if (isLegacyLightingPresetId(def.id)) {
        work.lighting.preset = def.id;
      }
      return JSON.stringify(work.graphics) !== JSON.stringify(this.deps.getDomain().graphics)
        || (isLegacyLightingPresetId(def.id) && this.deps.getDomain().lighting.preset !== def.id);
    });
  }

  applyLegacyGraphicsPreset(id: string): void {
    if (this.disposed) return;
    const def = findLegacyGraphicsPreset(id);
    if (!def || !isLegacyLightingPresetId(def.id)) {
      this.deps.showToast('error', `Unknown legacy graphics preset '${id}'.`);
      return;
    }
    const legacyId = def.id;
    this.deps.runDomainMutation((work) => {
      const next = applyGraphicsPresetDef(work.graphics, def);
      work.lighting.preset = legacyId;
      work.graphics = syncGraphicsWithViewSettings(next, work.lighting.background, work.cameraMode);
      return true;
    });
  }

  updateGraphicsSettings(patch: GraphicsSettingsPatch): void {
    if (this.disposed) return;
    this.deps.runDomainMutation((work) => {
      const next = mergeGraphicsSettingsPatch(work.graphics, patch);
      if (patch.background?.color) {
        const hex = backgroundToHex(patch.background.color);
        work.lighting.background = hex;
      }
      if (patch.camera?.projection) {
        work.cameraMode = patch.camera.projection === 'orthographic' ? 'orthographic' : 'perspective';
      }
      work.graphics = syncGraphicsWithViewSettings(next, work.lighting.background, work.cameraMode);
      return JSON.stringify(work.graphics) !== JSON.stringify(this.deps.getDomain().graphics)
        || work.lighting.background !== this.deps.getDomain().lighting.background
        || work.cameraMode !== this.deps.getDomain().cameraMode;
    });
  }

  resetGraphicsSettings(): void {
    if (this.disposed) return;
    this.deps.runDomainMutation((work) => {
      work.lighting = { preset: 'classic', background: 'white' };
      work.cameraMode = 'perspective';
      work.graphics = syncGraphicsWithViewSettings(
        legacyLightingToGraphicsSettings(work.lighting),
        work.lighting.background,
        'perspective',
      );
      return true;
    });
  }
}
