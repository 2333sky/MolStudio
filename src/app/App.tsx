import { useEffect } from 'react';
import { Header } from '@/components/header/Header';
import { LeftToolRail } from '@/components/left-rail/LeftToolRail';
import { SequenceBar } from '@/components/sequence/SequenceBar';
import { Viewport } from '@/components/viewport/Viewport';
import { CompareViewport } from '@/components/tmol/CompareViewport';
import { ToolPanelHost } from '@/components/panels/ToolPanelHost';
import { ObjectPanel } from '@/components/object-panel/ObjectPanel';
import { CommandBar } from '@/components/command/CommandBar';
import { CommandPalette } from '@/components/palette/CommandPalette';
import { CaptureDialog } from '@/components/capture/CaptureDialog';
import { Toasts } from '@/components/toasts/Toasts';
import { useUiStore } from '@/app/uiStore';
import { studioApi, useStudio } from '@/stores/studioStore';
import './App.css';

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return (
    tag === 'INPUT' ||
    tag === 'TEXTAREA' ||
    tag === 'SELECT' ||
    target.isContentEditable ||
    target.getAttribute('role') === 'textbox' ||
    target.getAttribute('role') === 'combobox'
  );
}

/**
 * App shell (docs/plan-v0.4.md §3.1):
 *   Header
 *   ├ Left rail │ Sequence bar
 *   │           │ Viewport (HUD/panels overlay it)
 *   │           │ Bottom drawer
 *   │           │ PyMOL> command bar
 *   │           └ Objects & Overlays panel (right)
 */
export function App() {
  // Responsive rule (§16.1): on narrow viewports collapse the right panel
  // first so it never crowds out the viewport. Re-expanding manually is
  // always allowed; the listener only reacts to crossing the breakpoint.
  useEffect(() => {
    const query = window.matchMedia('(max-width: 1024px)');
    const collapseOnNarrow = (narrow: boolean) => {
      if (narrow) studioApi.setRightCollapsed(true);
    };
    collapseOnNarrow(query.matches);
    const onChange = (event: MediaQueryListEvent) => collapseOnNarrow(event.matches);
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, []);

  // Global shortcuts (§16.6): Cmd/Ctrl+K opens the palette anywhere; "S"
  // toggles Pick mode when focus is not in a text field.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        useUiStore.getState().setPaletteOpen(true);
        return;
      }
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key.toLowerCase() !== 's') return;
      const ui = useUiStore.getState();
      if (ui.paletteOpen || ui.captureOpen || isTypingTarget(event.target)) return;
      const state = useStudio.getState();
      if (state.activeTool === 'pick') {
        studioApi.setActiveTool(null);
        if (state.toolPanel === 'pick') studioApi.openToolPanel(null);
      } else {
        if (state.activeTool === 'measure' && state.measurePicks.length > 0) {
          studioApi.cancelMeasure();
        }
        studioApi.setActiveTool('pick');
        studioApi.openToolPanel('pick');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  return (
    <div className="ms-app" data-testid="app">
      <Header />
      <div className="ms-app__body">
        <main className="ms-app__center">
          <SequenceBar />
          <div className="ms-app__stage">
            <Viewport />
            <CompareViewport />
            <LeftToolRail />
            <ToolPanelHost />
          </div>
          <CommandBar />
        </main>
        <ObjectPanel />
      </div>
      <CommandPalette />
      <CaptureDialog />
      <Toasts />
    </div>
  );
}
