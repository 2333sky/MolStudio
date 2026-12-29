/**
 * Bridge from electrostatics controller to the live StudioSession viewer and
 * domain objects. Tests can supply an in-memory fake `ElectrostaticsRuntime`
 * without WebGL, while the real app uses `defaultElectrostaticsRuntime`.
 */
import type { ElectrostaticGridV1 } from '@/domain/electrostatics';
import { session, useStudio } from '@/stores/studioStore';
import type { PaletteId } from './palette';
import type { BoundingBox } from './sampling';

export interface ElectrostaticObjectSummary {
  objectId: string;
  name: string;
  format: string;
  revision: number;
  atomCount: number;
}

export interface ElectrostaticStructureInfo {
  objectId: string;
  name: string;
  format: 'pdb' | 'mmcif';
  revision: number;
  atomCount: number;
  fingerprint: string;
  pdbText: string;
  bounds: BoundingBox | null;
}

export interface ElectrostaticsRuntime {
  listObjects(): ElectrostaticObjectSummary[];
  getStructureInfo(objectId?: string | null): ElectrostaticStructureInfo;
  getFingerprint(objectId: string): string | null;
  applyTheme(options: {
    grid: ElectrostaticGridV1;
    objectIds: string[];
    paletteId: PaletteId;
    rangeR: number;
    offset?: number;
    solverUrl?: string;
    jobId?: string | null;
    sourceKind?: 'solver' | 'external-dx';
    targetFingerprint?: string;
  }): Promise<{ objectIds: string[] }>;
  recolorTheme(options: { paletteId: PaletteId; rangeR: number }): Promise<boolean>;
  clearTheme(options?: { hideAutoShownSurface?: boolean }): Promise<void>;
  getSurfaceSamplePoints?(objectId: string): Array<[number, number, number]>;
  subscribeObjects?(callback: () => void): () => void;
}

export const defaultElectrostaticsRuntime: ElectrostaticsRuntime = {
  listObjects: () => session.listElectrostaticsObjects(),
  getStructureInfo: (objectId) => session.getElectrostaticsStructureForObject(objectId),
  getFingerprint: (objectId) => session.getElectrostaticsFingerprintForObject(objectId),
  applyTheme: (options) => session.applyElectrostaticsSurfaceTheme(options),
  getSurfaceSamplePoints: (objectId) => session.getSurfaceSamplePoints(objectId),
  recolorTheme: (options) => session.recolorElectrostaticsSurfaceTheme(options),
  clearTheme: (options) => session.clearElectrostaticsSurfaceTheme(options),
  subscribeObjects: (callback) => useStudio.subscribe(() => callback()),
};
