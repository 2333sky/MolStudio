import { useState, type FormEvent } from 'react';
import { CircleAlert, FilePlus2, FileUp, FolderOpen, LoaderCircle } from 'lucide-react';
import { studioApi } from '@/stores/studioStore';

interface OpenMenuContentProps {
  onClose: () => void;
  onPickStructureFile: () => void;
  onPickProjectFile: () => void;
  onNewProject: () => void;
}

const EXAMPLE_IDS = ['1hsg', '1ubq', '4hhb'];

export function OpenMenuContent({
  onClose,
  onPickStructureFile,
  onPickProjectFile,
  onNewProject,
}: OpenMenuContentProps) {
  const [query, setQuery] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const id = query.trim();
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

  return (
    <div className="ms-open-menu">
      <form className="ms-pop-form ms-open-menu__fetch" onSubmit={handleSubmit}>
        <span className="ms-pop-form__title">Fetch from RCSB</span>
        <div className="ms-pop-form__row">
          <input
            className="ms-input ms-input--mono"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              if (error) setError(null);
            }}
            placeholder="PDB ID, e.g. 1hsg"
            aria-label="PDB ID"
            data-autofocus
            disabled={pending}
            spellCheck={false}
            autoComplete="off"
          />
          <button type="submit" className="ms-btn ms-btn--primary" disabled={pending}>
            {pending ? <LoaderCircle size={16} className="ms-spin-icon" /> : null}
            {pending ? 'Fetching' : 'Fetch'}
          </button>
        </div>
        <div className="ms-open-menu__examples">
          <span className="ms-hint">Try</span>
          {EXAMPLE_IDS.map((id) => (
            <button
              key={id}
              type="button"
              className="ms-open-menu__example"
              onClick={() => {
                setQuery(id);
                setError(null);
              }}
              disabled={pending}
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

      <div className="ms-menu" role="group" aria-label="Local files and project">
        <button type="button" role="menuitem" className="ms-menu__item" onClick={onPickStructureFile}>
          <span className="ms-menu__icon">
            <FileUp size={16} />
          </span>
          <span className="ms-menu__label">Open PDB / mmCIF file…</span>
        </button>
        <button type="button" role="menuitem" className="ms-menu__item" onClick={onPickProjectFile}>
          <span className="ms-menu__icon">
            <FolderOpen size={16} />
          </span>
          <span className="ms-menu__label">Open project (.json)…</span>
        </button>
        <button type="button" role="menuitem" className="ms-menu__item" onClick={onNewProject}>
          <span className="ms-menu__icon">
            <FilePlus2 size={16} />
          </span>
          <span className="ms-menu__label">New project</span>
        </button>
      </div>
    </div>
  );
}
