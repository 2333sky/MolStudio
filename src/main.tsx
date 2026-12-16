import { createRoot } from 'react-dom/client';
import { App } from '@/app/App';
import { installEscapeStack } from '@/app/escapeStack';
import './styles/index.css';

/**
 * Boot the workbench.
 *
 * No <StrictMode>: the viewport mount effect talks to the viewer lifecycle
 * (mountViewer/unmountViewer); double-invoking it in dev would tear down the
 * engine endlessly. React 18 createRoot still provides concurrent rendering.
 */
function bootstrap() {
  const container = document.getElementById('root');
  if (!container) {
    throw new Error('MolStudio: #root element not found in index.html');
  }
  // Global layered Escape handling (plan §16.6) must be installed before
  // any popover, menu, drawer or modal registers a handler.
  installEscapeStack();
  createRoot(container).render(<App />);
}

bootstrap();
