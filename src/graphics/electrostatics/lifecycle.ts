/**
 * Minimal lifecycle event bus so `StudioSession` scene recall can notify the
 * electrostatics store without circular module imports. Never triggers solver
 * runs — subscribers only re-apply cached in-memory grids or mark stale.
 */
type SceneRecallListener = () => void;
type SurfaceClearedListener = () => void;

const sceneRecallListeners = new Set<SceneRecallListener>();
const surfaceClearedListeners = new Set<SurfaceClearedListener>();

export function emitElectrostaticsSceneRecalled(): void {
  for (const fn of sceneRecallListeners) {
    try {
      fn();
    } catch {
      // Listener errors must never break scene recall.
    }
  }
}

export function subscribeElectrostaticsSceneRecall(fn: SceneRecallListener): () => void {
  sceneRecallListeners.add(fn);
  return () => sceneRecallListeners.delete(fn);
}

export function hasElectrostaticsSceneRecallSubscribers(): boolean {
  return sceneRecallListeners.size > 0;
}

/** Notify controller that ES surface domain state was cleared (invalidate in-flight runs/recalls). */
export function emitElectrostaticsSurfaceCleared(): void {
  for (const fn of surfaceClearedListeners) {
    try {
      fn();
    } catch {
      // Never break domain mutations.
    }
  }
}

export function subscribeElectrostaticsSurfaceCleared(fn: SurfaceClearedListener): () => void {
  surfaceClearedListeners.add(fn);
  return () => surfaceClearedListeners.delete(fn);
}
