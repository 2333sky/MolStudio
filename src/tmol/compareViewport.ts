/**
 * Second viewport for a revision comparison.
 *
 * It owns its own viewer instance, shows one pinned revision and colours it on
 * the fixed scale of the comparison, so a colour means the same magnitude in
 * the table and in the structure. It never touches the main scene: the session
 * stays the only writer of the displayed structure.
 */

import { finalizeAtoms } from '../domain/atoms';
import { DEFAULT_CLIPPING } from '../domain/clipping';
import type { ViewerPort, ViewerProjection } from '../engine/types';

/** Object id the pinned revision is loaded under in the second viewer. */
export const COMPARE_OBJECT_ID = 'tmol-compare';

export interface CompareViewportRequest {
  /** Label of the pinned revision, e.g. `Repack v3`. */
  name: string;
  format: 'pdb' | 'mmcif';
  sourceText: string;
  /** Per-residue colours (`${chain}|${resi}`) on the fixed comparison scale. */
  colors: ReadonlyMap<string, string>;
  background: string;
  lighting?: string;
  onError?(message: string): void;
}

export type CompareViewerFactory = () => Promise<ViewerPort>;

async function defaultViewerFactory(): Promise<ViewerPort> {
  const { MolstarAdapter } = await import('../engine/molstarAdapter');
  return new MolstarAdapter();
}

async function safeUnmount(viewer: ViewerPort): Promise<void> {
  try {
    await viewer.unmount();
  } catch {
    // The container may already be gone; the plugin is disposed either way.
  }
}

export class CompareViewport {
  private viewer: ViewerPort | null = null;
  /** Bumped by every open and close, so stale work can tell it was superseded. */
  private sequence = 0;
  /** Viewers already handed to teardown; one is never unmounted twice. */
  private readonly released = new WeakSet<ViewerPort>();
  /**
   * Every teardown in order. The adapter removes the host class and clears the
   * background of the container only after several awaits, so a mount that
   * starts while a teardown is still landing loses its host CSS.
   */
  private teardown: Promise<void> = Promise.resolve();

  constructor(private readonly createViewer: CompareViewerFactory = defaultViewerFactory) {}

  isOpen(): boolean {
    return this.viewer !== null;
  }

  /** Loads `request` into `container`, replacing whatever was shown before. */
  async open(container: HTMLElement, request: CompareViewportRequest): Promise<void> {
    const token = ++this.sequence;
    await this.closeViewer();
    if (token !== this.sequence) return;

    const viewer = await this.createViewer();
    if (token !== this.sequence) {
      await this.release(viewer);
      return;
    }
    this.viewer = viewer;

    try {
      await viewer.mount(container, {
        onPointerMove: () => {},
        onPointerLeave: () => {},
        onClick: () => {},
        onHover: () => {},
        onContextMenu: () => {},
        onError: (message) => request.onError?.(message),
      });
      if (token !== this.sequence) {
        await this.release(viewer);
        return;
      }
      const loaded = await viewer.loadObject(COMPARE_OBJECT_ID, {
        name: request.name,
        format: request.format,
        sourceText: request.sourceText,
      });
      if (token !== this.sequence) {
        await this.release(viewer);
        return;
      }
      const table = finalizeAtoms(COMPARE_OBJECT_ID, loaded.rawAtoms, loaded.bonds ?? []);
      const colors = new Map<string, string>();
      for (const atom of table.atoms) {
        const hex = request.colors.get(atom.residueKey);
        if (hex) colors.set(atom.key, hex);
      }
      viewer.project(projectionFor(table.atoms.map((atom) => atom.key), colors, request));
      viewer.resetCamera();
    } catch (error) {
      if (token === this.sequence) await this.closeViewer();
      throw error;
    }
  }

  /** Copies a camera snapshot taken from the main viewport. */
  matchCamera(snapshot: unknown): void {
    if (!snapshot) return;
    this.viewer?.setCameraSnapshot(snapshot);
  }

  resetCamera(): void {
    this.viewer?.resetCamera();
  }

  async close(): Promise<void> {
    this.sequence += 1;
    await this.closeViewer();
  }

  private async closeViewer(): Promise<void> {
    const viewer = this.viewer;
    this.viewer = null;
    // Even with nothing of its own to close, a teardown an earlier call started
    // may still be landing on the container: nothing may mount until it is done.
    await (viewer ? this.release(viewer) : this.teardown);
  }

  /** Tears one viewer down once, behind every teardown already in flight. */
  private release(viewer: ViewerPort): Promise<void> {
    if (this.released.has(viewer)) return Promise.resolve();
    this.released.add(viewer);
    const queued = this.teardown.then(() => safeUnmount(viewer));
    this.teardown = queued.then(
      () => undefined,
      () => undefined,
    );
    return queued;
  }
}

function projectionFor(
  keys: readonly string[],
  colors: ReadonlyMap<string, string>,
  request: CompareViewportRequest,
): ViewerProjection {
  const all = new Set(keys);
  return {
    objects: [
      {
        objectId: COMPARE_OBJECT_ID,
        visible: true,
        masks: {
          cartoon: all,
          sticks: new Set<string>(),
          spheres: new Set<string>(),
          surface: new Set<string>(),
          lines: new Set<string>(),
        },
        colors,
        labels: new Map<string, string>(),
      },
    ],
    overlays: [],
    measurements: [],
    background: request.background,
    lighting: request.lighting ?? 'classic',
    clipping: { ...DEFAULT_CLIPPING },
    cameraMode: 'perspective',
    stickRadius: 0.2,
  };
}
