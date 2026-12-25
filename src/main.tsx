import { createRoot } from 'react-dom/client';
import { Theme } from '@astryxdesign/core/theme';
import { neutralTheme } from '@astryxdesign/theme-neutral/built';
import { embedded } from './app/extensionHost';
import { disposeBuiltinExtensions } from './app/builtinRailExtensions';
import { session } from './stores/studioStore';
import { bindWorkspace } from './tmol/workspace';
import { useTmolStore } from './tmol/store';
import { scoreInBackground } from './tmol/background';
import type { StudioBridge } from './sdk';
import { App } from '@/app/App';
import { ErrorBoundary } from '@/components/common/ErrorBoundary';
import { installEscapeStack } from '@/app/escapeStack';
import { registerBuiltinRailExtensions } from '@/app/builtinRailExtensions';
import '@astryxdesign/core/astryx.css';
import '@astryxdesign/theme-neutral/theme.css';
import './styles/index.css';

/**
 * Boot the workbench.
 *
 * No <StrictMode>: the viewport mount effect talks to the viewer lifecycle
 * (mountViewer/unmountViewer); double-invoking it in dev would tear down the
 * engine endlessly. React 19 createRoot still provides concurrent rendering.
 */
function bootstrap() {
  const container = document.getElementById('root');
  if (!container) {
    throw new Error('MolStudio: #root element not found in index.html');
  }
  // Global layered Escape handling (plan §16.6) must be installed before
  // any popover, menu, drawer or modal registers a handler.
  installEscapeStack();
  // Rail tools that ship with the app (TMol) register explicitly; the registry
  // itself has no import-time side effects.
  registerBuiltinRailExtensions();
  const root = createRoot(container);
  root.render(
    <Theme theme={neutralTheme} mode="light">
      <ErrorBoundary onExportEmergency={() => void session.saveProject()}>
        <App />
      </ErrorBoundary>
    </Theme>,
  );
  if (embedded) {
    const bridge: StudioBridge = {
      execute: line => session.executeCommand(line),
      loadPdb: (text, name) => session.loadFile(new File([text], name?.trim() || 'input.pdb')),
      score: scoreInBackground,
      bindWorkspace,
      selection: (id, keys) => session.workspaceSelection(id, keys),
      scoreState: id => {
        const store = useTmolStore.getState();
        return { busy: Boolean(store.job), attached: store.scores[id]?.jobId };
      },
      attachScore(jobId) {
        if (!/^[a-f0-9]{32}$/.test(jobId)) throw new Error('Invalid job ID');
        return session.executeCommand('tmol attach ' + jobId);
      },
      view: () => session.getView(),
      subscribe: listener => session.subscribe(listener),
      dispose() {
        root.unmount();
        disposeBuiltinExtensions();
        delete window.molstudioBridge;
      },
    };
    window.molstudioBridge = bridge;
  }
}

bootstrap();
