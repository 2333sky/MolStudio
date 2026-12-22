export interface StudioExtension {
  id: string;
  activate(): () => void;
}

/** One host per browsing context. Extensions own their registration cleanup. */
export class ExtensionHost {
  private active = new Map<string, () => void>();

  enable(extension: StudioExtension) {
    if (this.active.has(extension.id)) return;
    this.active.set(extension.id, extension.activate());
  }

  dispose() {
    for (const release of [...this.active.values()].reverse()) release();
    this.active.clear();
  }
}

export const embedded = typeof window !== 'undefined' && window.parent !== window;
export const tmolEnabled = !embedded || new URLSearchParams(location.search).get('tmol') !== 'off';
