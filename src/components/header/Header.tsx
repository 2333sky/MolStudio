import { useRef, useState } from 'react';
import {
  Camera,
  ChevronDown,
  CircleAlert,
  FolderOpen,
  Redo2,
  Save,
  Search,
  Undo2,
} from 'lucide-react';
import { APP_VERSION } from '@/domain/constants';
import { studioApi, useStudio } from '@/stores/studioStore';
import { useUiStore } from '@/app/uiStore';
import { reportOutcome, safeCall } from '@/app/actions';
import { classNames } from '@/app/format';
import { Badge } from '@astryxdesign/core/Badge';
import { Button } from '@astryxdesign/core/Button';
import { Kbd } from '@astryxdesign/core/Kbd';
import { BrandMark } from '@/components/common/BrandMark';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { Modal } from '@/components/common/Modal';
import { Popover } from '@/components/common/Popover';
import type { MissingResourceRecord } from '@/persistence/projectPackage';
import { ProjectPackageError } from '@/persistence/projectPackage';
import { OpenMenuContent } from './OpenMenuContent';
import './Header.css';

export function Header() {
  const project = useStudio((state) => state.project);
  const canUndo = useStudio((state) => state.canUndo);
  const canRedo = useStudio((state) => state.canRedo);
  const setPaletteOpen = useUiStore((state) => state.setPaletteOpen);
  const setCaptureOpen = useUiStore((state) => state.setCaptureOpen);

  const openButtonRef = useRef<HTMLButtonElement>(null);
  const [openAnchor, setOpenAnchor] = useState<HTMLElement | null>(null);
  const [confirmNewOpen, setConfirmNewOpen] = useState(false);
  const [packageMissing, setPackageMissing] = useState<MissingResourceRecord[] | null>(null);
  const [packageExportBusy, setPackageExportBusy] = useState(false);
  const [packageExportError, setPackageExportError] = useState<string | null>(null);
  const structureInputRef = useRef<HTMLInputElement>(null);
  const projectInputRef = useRef<HTMLInputElement>(null);

  const finishPackageExport = async (options: { allowIncomplete?: boolean; recomputeMissing?: boolean }) => {
    if (packageExportBusy || !studioApi.exportProjectPackage) return;
    setPackageExportBusy(true);
    setPackageExportError(null);
    try {
      await studioApi.exportProjectPackage(options);
      setPackageMissing(null);
    } catch (err) {
      if (err instanceof ProjectPackageError && err.missingResources) setPackageMissing(err.missingResources);
      setPackageExportError(err instanceof Error ? err.message : String(err));
    } finally {
      setPackageExportBusy(false);
    }
  };

  const handleExportProjectPackage = () => {
    setOpenAnchor(null);
    void (async () => {
      try {
        const missing = studioApi.planProjectPackageExport ? await studioApi.planProjectPackageExport() : [];
        if (!missing.length) {
          if (studioApi.exportProjectPackage) await studioApi.exportProjectPackage({ allowIncomplete: false });
        } else {
          setPackageExportError(null);
          setPackageMissing(missing);
        }
      } catch (err) {
        useUiStore.getState().pushNotice(err instanceof Error ? err.message : String(err), 'error');
      }
    })();
  };

  const handleUndo = () => {
    void safeCall(() => studioApi.undo(), 'Undo');
  };

  const handleRedo = () => {
    void safeCall(() => studioApi.redo(), 'Redo');
  };

  const handleSave = () => {
    void safeCall(() => studioApi.saveProject(), 'Save project');
  };

  const handleStructureFile = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    void reportOutcome(() => studioApi.loadFile(file), 'Load file');
  };

  const handleProjectFile = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    void safeCall(() => studioApi.openProjectFile(file), 'Open project');
  };

  const handleNewProject = () => {
    setOpenAnchor(null);
    if (project.dirty) {
      setConfirmNewOpen(true);
      return;
    }
    void safeCall(() => studioApi.newProject(), 'New project');
  };

  return (
    <header className="ms-header" data-testid="header">
      <div className="ms-header__brand">
        <span className="ms-header__mark">
          <BrandMark size={20} />
        </span>
        <span className="ms-header__name">MolStudio</span>
        <span className="ms-header__version">v{APP_VERSION}</span>
      </div>

      <span className="ms-header__divider" aria-hidden="true" />

      <div className="ms-header__project" title={project.dirty ? `${project.name} — Unsaved changes` : project.name}>
        <span className="ms-header__project-name">{project.name}</span>
        {project.dirty ? <span className="ms-header__dirty" aria-label="Unsaved changes" /> : null}
      </div>

      <span className="ms-header__divider" aria-hidden="true" />

      <div className="ms-header__group" role="group" aria-label="File actions">
        <button
          ref={openButtonRef}
          type="button"
          className={classNames('ms-header__btn', openAnchor && 'is-active')}
          aria-haspopup="dialog"
          aria-expanded={Boolean(openAnchor)}
          onClick={() => setOpenAnchor((current) => (current ? null : openButtonRef.current))}
          title="Open a structure, project, or package"
        >
          <FolderOpen size={16} strokeWidth={1.75} />
          <span className="ms-header__action-label">Open</span>
          <ChevronDown size={14} strokeWidth={1.75} className="ms-header__chevron" />
        </button>
        <button
          type="button"
          className="ms-header__btn"
          onClick={handleSave}
          title="Save project (Ctrl/⌘+S)"
        >
          <Save size={16} strokeWidth={1.75} />
          <span className="ms-header__action-label">Save</span>
        </button>
        <button
          type="button"
          className="ms-header__btn"
          onClick={handleUndo}
          disabled={!canUndo}
          title="Undo (Ctrl/⌘+Z)"
          aria-label="Undo"
        >
          <Undo2 size={16} strokeWidth={1.75} />
          <span className="ms-header__action-label">Undo</span>
        </button>
        <button
          type="button"
          className="ms-header__btn"
          onClick={handleRedo}
          disabled={!canRedo}
          title="Redo (Ctrl/⌘+Shift+Z)"
          aria-label="Redo"
        >
          <Redo2 size={16} strokeWidth={1.75} />
          <span className="ms-header__action-label">Redo</span>
        </button>
      </div>

      <div className="ms-header__spacer" />

      <button
        type="button"
        className="ms-header__search"
        onClick={() => setPaletteOpen(true)}
        aria-label="Search structures, tools and commands"
        title="Search (Ctrl/⌘ K)"
      >
        <Search size={15} strokeWidth={1.75} aria-hidden="true" />
        <span className="ms-header__search-label">Search</span>
        <Kbd keys="mod+k" className="ms-header__kbd" />
      </button>

      <button
        type="button"
        className="ms-header__btn"
        onClick={() => setCaptureOpen(true)}
        title="Capture viewport as PNG"
      >
        <Camera size={16} strokeWidth={1.75} />
        <span className="ms-header__action-label">Capture</span>
      </button>

      <input
        ref={structureInputRef}
        type="file"
        className="ms-sr-only"
        accept=".pdb,.ent,.cif,.mmcif"
        aria-hidden="true"
        tabIndex={-1}
        onChange={handleStructureFile}
      />
      <input
        ref={projectInputRef}
        type="file"
        className="ms-sr-only"
        accept=".json,application/json"
        aria-hidden="true"
        tabIndex={-1}
        onChange={handleProjectFile}
      />

      {openAnchor ? (
        <Popover
          anchor={openAnchor}
          onClose={() => setOpenAnchor(null)}
          placement="bottom-start"
          width={312}
          ariaLabel="Open structure or project"
          className="ms-popover--flush ms-popover--scroll"
        >
          <OpenMenuContent
            onClose={() => setOpenAnchor(null)}
            onPickStructureFile={() => {
              setOpenAnchor(null);
              structureInputRef.current?.click();
            }}
            onPickProjectFile={() => {
              setOpenAnchor(null);
              projectInputRef.current?.click();
            }}
            onNewProject={handleNewProject}
            onExportProjectPackage={handleExportProjectPackage}
          />
        </Popover>
      ) : null}

      {packageMissing ? (
        <Modal
          title="Export project package"
          subtitle={`${packageMissing.length} field resource${packageMissing.length === 1 ? '' : 's'} missing from memory and cache`}
          onClose={() => setPackageMissing(null)}
          width={520}
          className="ms-preflight-modal"
          footer={
            <>
              <Button
                label="Cancel"
                variant="secondary"
                isDisabled={packageExportBusy}
                onClick={() => setPackageMissing(null)}
              />
              <Button
                label="Recompute and export"
                variant="secondary"
                isDisabled={packageExportBusy}
                isLoading={packageExportBusy}
                data-testid="package-recompute-export"
                onClick={() => void finishPackageExport({ recomputeMissing: true, allowIncomplete: false })}
              />
              <Button
                label="Export incomplete anyway"
                variant="primary"
                isDisabled={packageExportBusy}
                data-testid="package-export-incomplete"
                onClick={() => void finishPackageExport({ allowIncomplete: true })}
              />
            </>
          }
        >
          <div className="ms-preflight" data-testid="package-export-preflight">
            <div className="ms-preflight__summary">
              <Badge variant="warning" label={`${packageMissing.length} missing`} />
              <span className="ms-preflight__summary-text">
                Recompute fields or export marked <code>incomplete</code>.
              </span>
            </div>
            <details className="ms-preflight__help">
              <summary>Recompute and export options</summary>
              <p>
                MLP fields recompute locally for the active surface. Electrostatics fields require a running
                APBS solver. Exporting incomplete keeps the package marked <code>incomplete</code> so missing
                fields stay explicit on reopen.
              </p>
            </details>
            <ul className="ms-preflight__list">
              {packageMissing.map((item) => (
                <li
                  key={item.fieldKey}
                  className="ms-preflight__item"
                  data-testid="package-missing-item"
                  title={item.usedBy.length ? `Used by ${item.usedBy.join(', ')}` : item.kind}
                >
                  <code className="ms-preflight__key">{item.fieldKey}</code>
                  <span className="ms-preflight__kind">{item.kind}</span>
                </li>
              ))}
            </ul>
            {packageExportError ? (
              <p className="ms-error-text ms-preflight__error" role="alert" data-testid="package-export-error">
                <CircleAlert size={14} strokeWidth={1.75} aria-hidden="true" />
                <span>{packageExportError}</span>
              </p>
            ) : null}
          </div>
        </Modal>
      ) : null}

      {confirmNewOpen ? (
        <ConfirmDialog
          title="New project"
          message="Discard unsaved changes and start a new project?"
          confirmLabel="Discard changes"
          danger
          onConfirm={() => safeCall(() => studioApi.newProject(), 'New project')}
          onClose={() => setConfirmNewOpen(false)}
        />
      ) : null}
    </header>
  );
}
