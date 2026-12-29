/**
 * ClippingController: session-side clipping commit/preview coordination.
 *
 * Keeps domain history commits separate from live (non-undoable) viewer previews,
 * flushes committed positions via ViewerPort, and cancels pending preview work
 * on dispose(). Pure domain math lives in domain/clipping and clippingFit.
 */
import { clipCommandLine, clippingEquals, normalizeClipping } from '../../domain/clipping';
import { computeFitClippingSettings } from '../../domain/clippingFit';
import { selectionSize, cloneSelection } from '../../domain/atoms';
import type { DomainState } from '../../domain/state';
import type { AtomSelection } from '../../domain/atoms';
import type { ClippingSettings } from '../../domain/types';
import type { ViewerPort } from '../../engine/types';

export interface ClippingControllerDeps {
  getDomain: () => DomainState;
  getViewer: () => ViewerPort | null;
  isViewerReady: () => boolean;
  runDomainMutation: (fn: (work: DomainState) => boolean, undoable?: boolean) => boolean;
  recordGuiOperation: (line: string, message: string) => void;
  publish: () => void;
  requestViewerSync: (state?: DomainState) => Promise<void>;
  pruneSelection: (sel: AtomSelection, state?: DomainState) => AtomSelection;
}

export class ClippingController {
  private readonly deps: ClippingControllerDeps;
  private disposed = false;
  private previewActive = false;

  constructor(deps: ClippingControllerDeps) {
    this.deps = deps;
  }

  attach(): void {
    this.disposed = false;
    this.previewActive = false;
  }

  /** True while a live preview has not been committed or cancelled. */
  hasActivePreview(): boolean {
    return this.previewActive;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.previewActive = false;
    try {
      void this.deps.getViewer()?.cancelClippingPreview?.()?.catch(() => {});
    } catch {
      // best-effort teardown cancellation
    }
  }

  async setClipping(settings: ClippingSettings): Promise<void> {
    if (this.disposed) return;
    const next = normalizeClipping(settings);
    let changed = false;
    this.deps.runDomainMutation((work) => {
      if (clippingEquals(work.clipping, next)) return false;
      work.clipping = next;
      changed = true;
      return true;
    }, true);
    this.previewActive = false;
    if (changed) {
      this.deps.recordGuiOperation(clipCommandLine(next), `Clipping set: ${clipCommandLine(next)}`);
      this.deps.publish();
    }
    const viewer = this.deps.getViewer();
    if (viewer?.commitClippingNow) {
      try {
        await viewer.commitClippingNow(next);
      } catch {
        // viewer sync loop will retry the domain clip on next projection
      }
    }
  }

  /** Live non-history clip preview coalesced by the viewer (Side View drag). */
  async previewClipping(settings: ClippingSettings): Promise<unknown> {
    const viewer = this.deps.getViewer();
    if (this.disposed || !viewer?.previewClipping) return { ok: false };
    this.previewActive = true;
    return viewer.previewClipping(normalizeClipping(settings));
  }

  /** Drop an uncommitted live preview without touching domain or undo history. */
  async cancelClippingPreview(): Promise<void> {
    this.previewActive = false;
    const viewer = this.deps.getViewer();
    if (viewer?.cancelClippingPreview) {
      try {
        await viewer.cancelClippingPreview();
      } catch {
        // ignore teardown-time cancellation failures
      }
    }
  }

  async fitClippingToSelection(): Promise<void> {
    if (this.disposed) return;
    const domain = this.deps.getDomain();
    const sel = this.deps.pruneSelection(domain.currentSelection, domain);
    const useSel = selectionSize(sel) > 0 ? sel : null;
    const points: [number, number, number][] = [];
    for (const obj of domain.objects) {
      const keys = useSel ? useSel.get(obj.id) : new Set(obj.atoms.map((atom) => atom.key));
      if (!keys || keys.size === 0) continue;
      for (const key of keys) {
        const atom = obj.byKey.get(key);
        if (atom) points.push([atom.x, atom.y, atom.z]);
      }
    }
    const next = computeFitClippingSettings(points);
    this.previewActive = false;
    this.deps.runDomainMutation((work) => {
      work.clipping = next;
      return true;
    }, true);
    this.deps.recordGuiOperation(clipCommandLine(next), `Clipping fit to ${useSel ? 'selection' : 'all atoms'}: ${clipCommandLine(next)}`);
    this.deps.publish();
    const viewer = this.deps.getViewer();
    if (viewer && this.deps.isViewerReady()) {
      await this.deps.requestViewerSync(this.deps.getDomain());
      try {
        const all = new Map<string, Set<string>>();
        for (const obj of this.deps.getDomain().objects) {
          all.set(obj.id, new Set(obj.atoms.map((atom) => atom.key)));
        }
        viewer.focusSelection(useSel ? cloneSelection(useSel) : all, {});
      } catch {
        // Camera fit is best-effort when no scene is visible.
      }
    }
  }
}
