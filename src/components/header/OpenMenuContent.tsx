import { useRef, useState, type FormEvent } from 'react';
import {
  CircleAlert,
  FileDown,
  FilePlus2,
  FileText,
  FileUp,
  FolderOpen,
  LoaderCircle,
  ScrollText,
} from 'lucide-react';
import { Button } from '@astryxdesign/core/Button';
import { TextInput } from '@astryxdesign/core/TextInput';
import { studioApi } from '@/stores/studioStore';
import { useUiStore } from '@/app/uiStore';
import { downloadText, readFileText } from '@/app/fileIo';

interface OpenMenuContentProps {
  onClose: () => void;
  onPickStructureFile: () => void;
  onPickProjectFile: () => void;
  onNewProject: () => void;
  onExportProjectPackage?: () => void;
}

const EXAMPLE_IDS = ['1hsg', '1ubq', '4hhb'];

export function OpenMenuContent({
  onClose,
  onPickStructureFile,
  onPickProjectFile,
  onNewProject,
  onExportProjectPackage,
}: OpenMenuContentProps) {
  const [query, setQuery] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [importingPackage, setImportingPackage] = useState(false);
  const pmlInputRef = useRef<HTMLInputElement>(null);
  const packageInputRef = useRef<HTMLInputElement>(null);

  const handleImportPackage = async (file: File | undefined) => {
    if (!file) return;
    setImportingPackage(true);
    try {
      if (studioApi.openProjectPackageFile) await studioApi.openProjectPackageFile(file);
      else await studioApi.openProjectFile(file);
      useUiStore.getState().pushNotice('Opened project package.', 'info');
      onClose();
    } catch (err) {
      useUiStore.getState().pushNotice(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setImportingPackage(false);
    }
  };

  const handleExportPackageClick = () => {
    if (onExportProjectPackage) {
      onExportProjectPackage();
      return;
    }
    void (async () => {
      try {
        if (!studioApi.exportProjectPackage) return;
        await studioApi.exportProjectPackage({ allowIncomplete: false });
        onClose();
      } catch (err) {
        useUiStore.getState().pushNotice(err instanceof Error ? err.message : String(err), 'error');
      }
    })();
  };

  const handleExportPml = () => {
    downloadText('molstudio-session.pml', studioApi.exportPml(), 'text/x-pymol;charset=utf-8');
    useUiStore.getState().pushNotice('Exported session PML.', 'info');
    onClose();
  };

  const handleExportLog = () => {
    downloadText('molstudio-events.json', studioApi.exportEventLog(), 'application/json;charset=utf-8');
    useUiStore.getState().pushNotice('Exported event log.', 'info');
    onClose();
  };

  const handleImportPml = async (file: File | undefined) => {
    if (!file) return;
    setImporting(true);
    try {
      const text = await readFileText(file);
      const outcomes = await studioApi.importPml(text);
      const errors = outcomes.filter((outcome) => outcome.status === 'error');
      if (errors.length > 0) {
        const first = errors[0];
        const where = first.line !== undefined ? `line ${first.line}: ` : '';
        const failedIndex = outcomes.indexOf(first);
        const committed = outcomes
          .slice(0, failedIndex < 0 ? 0 : failedIndex)
          .filter((outcome) => outcome.status === 'ok' || outcome.status === 'noop').length;
        const tail = committed > 0 ? ` (${committed} earlier command${committed === 1 ? '' : 's'} committed)` : '';
        useUiStore.getState().pushNotice(`PML import: ${where}${first.message}${tail}`, 'error');
      } else {
        useUiStore
          .getState()
          .pushNotice(`Imported ${outcomes.length} PML command${outcomes.length === 1 ? '' : 's'}.`, 'info');
      }
      onClose();
    } catch (err) {
      useUiStore.getState().pushNotice(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setImporting(false);
    }
  };

  const fetchStructureById = async (rawId: string) => {
    const id = rawId.trim();
    if (!/^[A-Za-z0-9]{2,12}$/.test(id)) {
      setError('Enter a PDB ID such as 1hsg.');
      return;
    }
    setPending(true);
    setError(null);
    try {
      const outcome = await studioApi.fetchStructure(id);
      if (outcome && outcome.status !== 'ok' && outcome.status !== 'noop') {
        setError(outcome.message || `Could not fetch ${id}.`);
        return;
      }
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPending(false);
    }
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    await fetchStructureById(query);
  };

  return (
    <div className="ms-open-menu">
      <form className="ms-pop-form ms-open-menu__fetch" onSubmit={handleSubmit}>
        <div className="ms-pop-form__row">
          <TextInput
            label="PDB ID"
            isLabelHidden
            size="sm"
            containerClassName="ms-open-menu__pdb-field"
            value={query}
            onChange={(next) => {
              setQuery(next);
              if (error) setError(null);
            }}
            placeholder="PDB ID"
            hasAutoFocus
            isDisabled={pending}
            hasSpellCheck={false}
            autoComplete="off"
          />
          <Button
            type="submit"
            label={pending ? 'Fetching' : 'Fetch'}
            variant="primary"
            size="sm"
            isDisabled={pending}
            isLoading={pending}
          />
        </div>
        <div className="ms-open-menu__examples">
          <span className="ms-open-menu__examples-label">Try</span>
          {EXAMPLE_IDS.map((id) => (
            <button
              key={id}
              type="button"
              className="ms-open-menu__example"
              onClick={() => void fetchStructureById(id)}
              disabled={pending}
              title={`Fetch ${id} from RCSB`}
            >
              {id}
            </button>
          ))}
        </div>
        {error ? (
          <p className="ms-error-text" role="alert">
            <CircleAlert size={16} /> {error}
          </p>
        ) : null}
      </form>

      <hr className="ms-menu__divider" />

      <div className="ms-menu" role="group" aria-label="Files">
        <div className="ms-menu__heading">Files</div>
        <button type="button" role="menuitem" className="ms-menu__item" onClick={onPickStructureFile}>
          <span className="ms-menu__icon" aria-hidden="true">
            <FileUp size={16} />
          </span>
          <span className="ms-menu__label">Open structure…</span>
          <span className="ms-menu__detail" aria-hidden="true">
            PDB · mmCIF
          </span>
        </button>
        <button type="button" role="menuitem" className="ms-menu__item" onClick={onPickProjectFile}>
          <span className="ms-menu__icon" aria-hidden="true">
            <FolderOpen size={16} />
          </span>
          <span className="ms-menu__label">Open project…</span>
          <span className="ms-menu__detail" aria-hidden="true">
            JSON
          </span>
        </button>
        <button
          type="button"
          role="menuitem"
          className="ms-menu__item"
          disabled={importingPackage}
          onClick={() => packageInputRef.current?.click()}
        >
          <span className="ms-menu__icon" aria-hidden="true">
            {importingPackage ? <LoaderCircle size={16} className="ms-spin-icon" /> : <FolderOpen size={16} />}
          </span>
          <span className="ms-menu__label">
            {importingPackage ? 'Opening package…' : 'Open project package…'}
          </span>
          <span className="ms-menu__detail" aria-hidden="true">
            .zip
          </span>
        </button>
        <button type="button" role="menuitem" className="ms-menu__item" onClick={handleExportPackageClick}>
          <span className="ms-menu__icon" aria-hidden="true">
            <FileDown size={16} />
          </span>
          <span className="ms-menu__label">Export project package…</span>
          <span className="ms-menu__detail" aria-hidden="true">
            .zip
          </span>
        </button>
        <button type="button" role="menuitem" className="ms-menu__item" onClick={onNewProject}>
          <span className="ms-menu__icon" aria-hidden="true">
            <FilePlus2 size={16} />
          </span>
          <span className="ms-menu__label">New project</span>
        </button>
      </div>

      <hr className="ms-menu__divider" />

      <div className="ms-menu" role="group" aria-label="Export and import">
        <div className="ms-menu__heading">Session scripts</div>
        <button type="button" role="menuitem" className="ms-menu__item" onClick={handleExportPml}>
          <span className="ms-menu__icon" aria-hidden="true">
            <FileDown size={16} />
          </span>
          <span className="ms-menu__label">Export PML</span>
          <span className="ms-menu__detail" aria-hidden="true">
            .pml
          </span>
        </button>
        <button type="button" role="menuitem" className="ms-menu__item" onClick={handleExportLog}>
          <span className="ms-menu__icon" aria-hidden="true">
            <ScrollText size={16} />
          </span>
          <span className="ms-menu__label">Export event log</span>
          <span className="ms-menu__detail" aria-hidden="true">
            .json
          </span>
        </button>
        <button
          type="button"
          role="menuitem"
          className="ms-menu__item"
          disabled={importing}
          title="Runs safe PML commands only"
          onClick={() => pmlInputRef.current?.click()}
        >
          <span className="ms-menu__icon" aria-hidden="true">
            {importing ? <LoaderCircle size={16} className="ms-spin-icon" /> : <FileText size={16} />}
          </span>
          <span className="ms-menu__label">{importing ? 'Importing…' : 'Import PML…'}</span>
          <span className="ms-menu__detail" aria-hidden="true">
            .pml
          </span>
        </button>
      </div>

      <input
        ref={packageInputRef}
        type="file"
        className="ms-sr-only"
        accept=".zip,.molstudio-package.zip,application/zip"
        aria-label="Open project package file"
        data-testid="project-package-input"
        tabIndex={-1}
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = '';
          void handleImportPackage(file);
        }}
      />
      <input
        ref={pmlInputRef}
        type="file"
        className="ms-sr-only"
        accept=".pml,.txt,text/plain"
        aria-label="Import PML file"
        tabIndex={-1}
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = '';
          void handleImportPml(file);
        }}
      />
    </div>
  );
}
