import type { CommandOutcomeView, StudioViewState } from './domain/types';

export interface StudioBridge {
  bindWorkspace(value: import('./tmol/workspace').Binding): void;
  selection(id: string, keys?: string[]): string[];
  scoreState(id: string): { busy: boolean; attached?: string };
  loadPdb(text: string, name?: string): Promise<CommandOutcomeView>;
  execute(line: string): Promise<CommandOutcomeView>;
  score(objectId: string, submitted?: (id: string) => void): Promise<CommandOutcomeView>;
  attachScore(jobId: string): Promise<CommandOutcomeView>;
  view(): StudioViewState;
  subscribe(listener: () => void): () => void;
  dispose(): void;
}

declare global {
  interface Window { molstudioBridge?: StudioBridge }
}

/** Trusted same-origin host. The iframe isolates PR #11's module-level stores. */
export async function createMolStudio(options: {
  container: HTMLElement;
  url?: string;
  tmol?: false | { provider: string };
}): Promise<StudioBridge> {
  const url = new URL(options.url ?? '/', location.href);
  if (url.origin !== location.origin) throw new Error('MolStudio requires a same-origin page');
  url.searchParams.set('tmol', options.tmol === false ? 'off' : 'on');
  const frame = document.createElement('iframe');
  frame.title = 'MolStudio';
  frame.style.cssText = 'border:0;width:100%;height:100%';
  frame.src = url.href;
  let bridge: StudioBridge | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('MolStudio load timeout')), 30000);
      frame.onload = () => { clearTimeout(timer); resolve(); };
      options.container.append(frame);
    });
    bridge = frame.contentWindow?.molstudioBridge;
    if (!bridge) throw new Error('Missing MolStudio bridge');
    if (options.tmol) {
      const provider = new URL(options.tmol.provider, location.href);
      if (!/^https?:$/.test(provider.protocol) || provider.username || provider.password ||
          provider.search || provider.hash || !/^[\w./:-]+$/.test(provider.href)) {
        throw new Error('Expected a plain HTTP(S) provider URL');
      }
      const result = await bridge.execute('tmol backend ' + provider.href);
      if (result.status !== 'ok') throw new Error(result.message);
    }
    return { ...bridge, dispose() {
      bridge?.dispose();
      bridge = undefined;
      frame.remove();
    } };
  } catch (e) {
    bridge?.dispose();
    frame.remove();
    throw e;
  }
}
