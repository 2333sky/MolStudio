import { useRef, type ChangeEvent } from 'react';
import { FolderOpen } from 'lucide-react';
import { reportOutcome } from '@/app/actions';
import { studioApi } from '@/stores/studioStore';

/**
 * Empty-state CTA that opens a local structure file. The picker lives with
 * the button that needs it so each panel can offer "Open PDB…" without
 * depending on the header's private file input or widening the Studio API.
 */
export function OpenStructureButton() {
  const inputRef = useRef<HTMLInputElement>(null);

  const handleFile = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    void reportOutcome(() => studioApi.loadFile(file), 'Load file');
  };

  return (
    <>
      <button
        type="button"
        className="ms-btn ms-btn--primary ms-btn--sm"
        onClick={() => inputRef.current?.click()}
      >
        <FolderOpen size={14} aria-hidden="true" /> Open PDB…
      </button>
      <input
        ref={inputRef}
        type="file"
        accept=".pdb,.ent,.cif,.mmcif"
        className="ms-sr-only"
        aria-hidden="true"
        tabIndex={-1}
        onChange={handleFile}
      />
    </>
  );
}
