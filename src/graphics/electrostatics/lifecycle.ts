/**
 * Minimal lifecycle event bus so `StudioSession` scene recall can notify the
 * electrostatics store without circular module imports. Never triggers solver
 * runs — subscribers only re-apply cached in-memory grids or mark stale.
 */
type SceneRecallListener = () => void;

const sceneRecallListeners = new Set<SceneRecallListener>();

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
