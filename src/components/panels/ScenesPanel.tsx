import { Check, Download, PanelsTopLeft, Pencil, Plus, Trash2, Upload, X } from 'lucide-react';
import { useEffect, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import { safeCall } from '@/app/actions';
import { downloadText, readFileText } from '@/app/fileIo';
import { useUiStore } from '@/app/uiStore';
import { studioApi, useStudio } from '@/stores/studioStore';
import { ToolPanel } from './ToolPanel';
import { OpenStructureButton } from './OpenStructureButton';

function fileStem(name: string): string {
  const slug = name.trim().replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return slug || 'scene';
}


export function ScenesPanel() {
  const scenes = useStudio((state) => state.scenes);
  const objects = useStudio((state) => state.objects);
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingName, setEditingName] = useState('');
  const [busy, setBusy] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const renameButtons = useRef<Record<string, HTMLButtonElement | null>>({});
  const focusRenameScene = useRef<string | null>(null);

  // Renaming replaces the row's Rename button with an input; when the edit
  // ends, put focus back on the restored trigger instead of dropping it to
  // <body> (Esc then closes the panel on the next press).
  useEffect(() => {
    if (editingId !== null) return;
    const pending = focusRenameScene.current;
    if (!pending) return;
    focusRenameScene.current = null;
    renameButtons.current[pending]?.focus();
  }, [editingId]);

  const notify = (message: string) => useUiStore.getState().pushNotice(message, 'info');

  const onCapture = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) {
      setError('Enter a scene name.');
      return;
    }
    setError(null);
    setBusy(true);
    const id = await safeCall(() => studioApi.captureScene(trimmed), 'Store scene');
    setBusy(false);
    if (id) {
      setName('');
      notify(`Stored scene '${trimmed}'.`);
    }
  };

  const onRecall = async (sceneId: string, sceneName: string) => {
    const recalled = await safeCall(async () => {
      await studioApi.recallScene(sceneId);
      return true;
    }, 'Recall scene');
    if (recalled) notify(`Recalled scene '${sceneName}'.`);
  };

  const onStartRename = (sceneId: string, sceneName: string) => {
    setEditingId(sceneId);
    setEditingName(sceneName);
    setError(null);
  };

  const stopRename = (sceneId: string) => {
    focusRenameScene.current = sceneId;
    setEditingId(null);
    setEditingName('');
  };

  const onConfirmRename = async (sceneId: string) => {
    const trimmed = editingName.trim();
    if (!trimmed) {
      setError('Scene name cannot be empty.');
      return;
    }
    const renamed = await safeCall(async () => {
      await studioApi.renameScene(sceneId, trimmed);
      return true;
    }, 'Rename scene');
    if (renamed) {
      focusRenameScene.current = sceneId;
      setEditingId(null);
      setEditingName('');
      setError(null);
    }
  };

  const onDelete = async (sceneId: string, sceneName: string) => {
    const deleted = await safeCall(async () => {
      await studioApi.deleteScene(sceneId);
      return true;
    }, 'Delete scene');
    if (deleted) {
      notify(`Deleted scene '${sceneName}'.`);
    }
  };

  const onExport = (sceneId: string, sceneName: string) => {
    try {
      const text = studioApi.exportSceneFile(sceneId);
      downloadText(`${fileStem(sceneName)}.molscene.json`, text, 'application/json;charset=utf-8');
    } catch (exportError) {
      useUiStore
        .getState()
        .pushNotice(exportError instanceof Error ? exportError.message : String(exportError), 'error');
    }
  };

  const onImportFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    setError(null);
    setBusy(true);
    try {
      const text = await readFileText(file);
      const id = await safeCall(() => studioApi.importSceneFile(text), 'Import scene');
      if (id) notify('Imported scene from file.');
    } catch (readError) {
      setError(readError instanceof Error ? readError.message : String(readError));
    } finally {
      setBusy(false);
    }
  };

  if (objects.length === 0) {
    return (
      <ToolPanel toolId="scenes" title="Scenes" icon={PanelsTopLeft}>
        <div className="ms-empty" data-testid="scenes-empty">
          <span className="ms-empty__icon" aria-hidden="true">
            <PanelsTopLeft size={18} />
          </span>
          <div className="ms-empty__title">No structures yet</div>
          <p>
            Scenes save the camera, clipping, styles and visibility as a named view. Open a PDB
            structure first, then capture views to recall later.
          </p>
          <div className="ms-empty__actions">
            <OpenStructureButton />
          </div>
        </div>
      </ToolPanel>
    );
  }

  return (
    <ToolPanel
      toolId="scenes"
      title="Scenes"
      icon={PanelsTopLeft}
      note={
        <>
          Scene files carry a checksum plus object fingerprints (name, atom count, coordinate
          signature); importing requires the same structures to be loaded.
        </>
      }
    >
      <p className="ms-tool-panel__desc">
        Save camera, clipping, stick radius, lighting and per-object visibility / styles as a named
        scene, then recall them with one click or <span className="ms-mono">scene recall, name</span>.
      </p>

      <form className="ms-panel-form" onSubmit={onCapture}>
        <label className="ms-field" htmlFor="scene-name">
          <span className="ms-field__label">New scene name</span>
          <input
            id="scene-name"
            className="ms-input"
            value={name}
            onChange={(event) => {
              setName(event.target.value);
              setError(null);
            }}
            placeholder="e.g. binding site"
            spellCheck={false}
          />
        </label>
        <button type="submit" className="ms-btn ms-btn--primary ms-btn--block" disabled={busy}>
          <Plus size={16} /> Capture current view
        </button>
      </form>

      {error ? (
        <p className="ms-error-text" role="alert">
          {error}
        </p>
      ) : null}

      {scenes.length === 0 ? (
        <div className="ms-empty" data-testid="scenes-empty">
          <span className="ms-empty__icon" aria-hidden="true">
            <PanelsTopLeft size={18} />
          </span>
          <div className="ms-empty__title">No saved scenes</div>
          <p>
            Name a view above and capture it. Scenes store camera, clipping, styles and visibility
            in the project file.
          </p>
        </div>
      ) : (
        <ul className="ms-p1-list" data-testid="scenes-list">
          {scenes.map((scene) => {
            const editing = editingId === scene.id;
            return (
              <li key={scene.id} className="ms-p1-list__item">
                <div className="ms-p1-list__main">
                  {editing ? (
                    <input
                      className="ms-input ms-input--sm"
                      value={editingName}
                      aria-label={`New name for scene ${scene.name}`}
                      onChange={(event) => setEditingName(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') {
                          event.preventDefault();
                          void onConfirmRename(scene.id);
                        } else if (event.key === 'Escape') {
                          event.preventDefault();
                          event.stopPropagation();
                          stopRename(scene.id);
                        }
                      }}
                      autoFocus
                    />
                  ) : (
                    <span className="ms-p1-list__name">{scene.name}</span>
                  )}
                  <span className="ms-p1-list__meta">
                    {scene.hasCamera ? 'camera' : 'no camera'}
                    {scene.clipping.enabled ? ' · clip on' : ''}
                  </span>
                </div>
                <div className="ms-p1-list__actions">
                  {editing ? (
                    <>
                      <button
                        type="button"
                        className="ms-icon-btn ms-icon-btn--sm"
                        aria-label={`Save name for scene ${scene.name}`}
                        title="Save name"
                        onClick={() => void onConfirmRename(scene.id)}
                      >
                        <Check size={15} />
                      </button>
                      <button
                        type="button"
                        className="ms-icon-btn ms-icon-btn--sm"
                        aria-label="Cancel rename"
                        title="Cancel"
                        onClick={() => stopRename(scene.id)}
                      >
                        <X size={15} />
                      </button>
                    </>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="ms-btn ms-btn--sm"
                        onClick={() => void onRecall(scene.id, scene.name)}
                        disabled={busy}
                      >
                        Recall
                      </button>
                      <button
                        type="button"
                        className="ms-icon-btn ms-icon-btn--sm"
                        ref={(node) => {
                          renameButtons.current[scene.id] = node;
                        }}
                        aria-label={`Rename scene ${scene.name}`}
                        title="Rename"
                        onClick={() => onStartRename(scene.id, scene.name)}
                      >
                        <Pencil size={14} />
                      </button>
                      <button
                        type="button"
                        className="ms-icon-btn ms-icon-btn--sm"
                        aria-label={`Export scene ${scene.name}`}
                        title="Export scene file"
                        onClick={() => onExport(scene.id, scene.name)}
                      >
                        <Download size={14} />
                      </button>
                      <button
                        type="button"
                        className="ms-icon-btn ms-icon-btn--sm"
                        aria-label={`Delete scene ${scene.name}`}
                        title="Delete"
                        onClick={() => void onDelete(scene.id, scene.name)}
                      >
                        <Trash2 size={14} />
                      </button>
                    </>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      <input
        ref={fileInputRef}
        type="file"
        accept=".json,.molscene.json,application/json"
        className="ms-sr-only"
        aria-label="Import scene file"
        tabIndex={-1}
        onChange={(event) => void onImportFile(event)}
      />
      <button
        type="button"
        className="ms-btn ms-btn--sm"
        disabled={busy}
        onClick={() => fileInputRef.current?.click()}
      >
        <Upload size={14} /> Import scene file…
      </button>
    </ToolPanel>
  );
}
