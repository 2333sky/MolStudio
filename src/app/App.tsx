import { useEffect, useRef, useState } from 'react';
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
import { Modal } from '@/components/common/Modal';
import { useUiStore } from '@/app/uiStore';
import { session, studioApi, useStudio } from '@/stores/studioStore';
import {
  clearAutosaveDraft,
  loadAutosaveDraft,
  saveAutosaveDraft,
  type AutosaveDraft,
} from '@/persistence/autosave';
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

const SHORTCUTS: ReadonlyArray<{ keys: string; description: string }> = [
  { keys: 'Cmd/Ctrl + K', description: 'Open command palette' },
  { keys: 'Cmd/Ctrl + Z', description: 'Undo last action' },
  { keys: 'Cmd/Ctrl + Shift + Z / Y', description: 'Redo action' },
  { keys: 'Cmd/Ctrl + S', description: 'Export / save project JSON' },
  { keys: 'S', description: 'Toggle Pick selection tool' },
  { keys: '/', description: 'Focus PyMOL> command bar' },
  { keys: '?', description: 'Show / hide keyboard shortcuts' },
  { keys: 'Escape', description: 'Close active menu, modal, or tool' },
];

const AUTOSAVE_DEBOUNCE_MS = 2000;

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
  const sequenceVisible = useStudio((s) => s.sequenceVisible);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [recoveryDraft, setRecoveryDraft] = useState<AutosaveDraft | null>(null);
  const [recovering, setRecovering] = useState(false);
  const [recoveryError, setRecoveryError] = useState<string | null>(null);
  const autosaveGenRef = useRef(0);
  const autosaveFailedNotifiedRef = useRef(false);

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

  // Check IndexedDB on startup for an unsaved crash-recovery draft.
  useEffect(() => {
    let cancelled = false;
    void loadAutosaveDraft().then((draft) => {
      if (cancelled || !draft) return;
      if (useStudio.getState().objects.length === 0) {
        setRecoveryDraft(draft);
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // Debounced IndexedDB autosave whenever the session has unsaved changes,
  // guarded by a monotonic generation counter so stale async writes never
  // overwrite newer state.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const unsubscribe = useStudio.subscribe((state, prev) => {
      if (state.project.dirty === prev.project.dirty && state.objects === prev.objects && state.events.length === prev.events.length) {
        return;
      }
      if (!state.project.dirty || state.objects.length === 0) {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        return;
      }
      if (timer) clearTimeout(timer);
      const gen = ++autosaveGenRef.current;
      timer = setTimeout(() => {
        timer = null;
        if (gen !== autosaveGenRef.current) return;
        const current = useStudio.getState();
        if (!current.project.dirty || current.objects.length === 0) return;
        let payload: { projectName: string; json: string };
        try {
          payload = session.serializeCurrentProjectJson();
        } catch {
          return;
        }
        void saveAutosaveDraft(payload.projectName, payload.json).then((ok) => {
          if (!ok && gen === autosaveGenRef.current && !autosaveFailedNotifiedRef.current) {
            autosaveFailedNotifiedRef.current = true;
            console.warn('[MolStudio] IndexedDB autosave failed; save manually with Cmd/Ctrl+S.');
          }
        });
      }, AUTOSAVE_DEBOUNCE_MS);
    });
    return () => {
      unsubscribe();
      if (timer) clearTimeout(timer);
    };
  }, []);

  // Warn before leaving when there are unsaved changes in the current project.
  useEffect(() => {
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (useStudio.getState().project.dirty) {
        event.preventDefault();
        event.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, []);

  // Global shortcuts (§16.6): Cmd/Ctrl+K palette, Cmd/Ctrl+Z/Shift+Z undo/redo,
  // Cmd/Ctrl+S save project, "S" Pick toggle, "/" focus CLI, "?" shortcuts help.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const mod = event.metaKey || event.ctrlKey;
      const keyLower = event.key.toLowerCase();

      if (mod && !event.altKey && keyLower === 'k') {
        event.preventDefault();
        useUiStore.getState().setPaletteOpen(true);
        return;
      }
      if (mod && !event.altKey && keyLower === 's') {
        event.preventDefault();
        void studioApi.saveProject();
        return;
      }
      if (mod && !event.altKey && !isTypingTarget(event.target)) {
        if (keyLower === 'z' && !event.shiftKey) {
          event.preventDefault();
          void studioApi.undo();
          return;
        }
        if ((keyLower === 'z' && event.shiftKey) || keyLower === 'y') {
          event.preventDefault();
          void studioApi.redo();
          return;
        }
      }
      if (mod || event.altKey) return;
      const ui = useUiStore.getState();
      if (ui.paletteOpen || ui.captureOpen || isTypingTarget(event.target)) return;

      if (event.key === '/') {
        event.preventDefault();
        const input = document.querySelector<HTMLInputElement>('#ms-cmd-input');
        input?.focus();
        return;
      }
      if (event.key === '?') {
        event.preventDefault();
        setShortcutsOpen((prev) => !prev);
        return;
      }
      if (keyLower !== 's') return;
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

  const handleRestoreDraft = async () => {
    if (!recoveryDraft) return;
    setRecovering(true);
    setRecoveryError(null);
    try {
      await session.openProjectText(recoveryDraft.json);
      await clearAutosaveDraft();
      setRecoveryDraft(null);
    } catch (err) {
      setRecoveryError(err instanceof Error ? err.message : String(err));
    } finally {
      setRecovering(false);
    }
  };

  const handleDiscardDraft = () => {
    void clearAutosaveDraft();
    setRecoveryDraft(null);
    setRecoveryError(null);
  };

  return (
    <div className="ms-app" data-testid="app">
      <Header />
      <div className="ms-app__body">
        <main className="ms-app__center">
          {sequenceVisible ? <SequenceBar /> : null}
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
      {recoveryDraft && (
        <Modal
          onClose={handleDiscardDraft}
          title="Recover unsaved session?"
          footer={
            <>
              <button type="button" className="ms-btn" disabled={recovering} onClick={handleDiscardDraft}>
                Discard
              </button>
              <button
                type="button"
                className="ms-btn ms-btn--primary"
                disabled={recovering}
                onClick={() => void handleRestoreDraft()}
              >
                {recovering ? 'Restoring...' : 'Restore draft'}
              </button>
            </>
          }
        >
          <div className="ms-recovery" data-testid="autosave-recovery-modal">
            <p>
              An unsaved autosave draft for <strong>{recoveryDraft.projectName}</strong> was found
              (saved {new Date(recoveryDraft.savedAt).toLocaleString()}).
            </p>
            {recoveryError ? <p className="ms-error-text">{recoveryError}</p> : null}
          </div>
        </Modal>
      )}
      {shortcutsOpen && (
        <Modal
          onClose={() => setShortcutsOpen(false)}
          title="Keyboard shortcuts"
        >
          <table className="ms-shortcuts-table" data-testid="shortcuts-modal">
            <tbody>
              {SHORTCUTS.map((item) => (
                <tr key={item.keys}>
                  <td className="ms-shortcuts-table__keys">
                    <span className="ms-shortcuts-keys">
                      {item.keys.split(' + ').map((part, groupIndex) => (
                        <span key={part} className="ms-shortcuts-keys__part">
                          {groupIndex > 0 ? (
                            <span className="ms-shortcuts-keys__sep" aria-hidden="true">+</span>
                          ) : null}
                          {part.split(' / ').map((alt, altIndex) => (
                            <span key={alt} className="ms-shortcuts-keys__part">
                              {altIndex > 0 ? (
                                <span className="ms-shortcuts-keys__sep" aria-hidden="true">/</span>
                              ) : null}
                              <kbd className="ms-kbd">{alt}</kbd>
                            </span>
                          ))}
                        </span>
                      ))}
                    </span>
                  </td>
                  <td className="ms-shortcuts-table__desc">{item.description}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Modal>
      )}
    </div>
  );
}
