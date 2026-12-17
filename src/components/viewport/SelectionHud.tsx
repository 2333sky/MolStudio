import { useState, type FormEvent } from 'react';
import {
  BookmarkPlus,
  ChevronDown,
  Eye,
  EyeOff,
  Palette,
  Tag,
  X,
  ZoomIn,
} from 'lucide-react';
import { studioApi, useStudio } from '@/stores/studioStore';
import { REP_INFO } from '@/domain/constants';
import { safeCall } from '@/app/actions';
import { runCommandFromUi } from '@/app/commands';
import { classNames } from '@/app/format';
import { Popover } from '@/components/common/Popover';
import { RepGlyph } from '@/components/common/RepGlyph';
import { ColorMenuContent } from '@/components/common/ColorMenuContent';

type HudMenuId = 'show' | 'hide' | 'color' | 'label' | 'save';

interface OpenMenu {
  id: HudMenuId;
  anchor: HTMLElement;
}

const LABEL_ACTIONS = [
  {
    id: 'residue',
    label: 'Residue name + number',
    detail: 'e.g. ASP-25',
    command: 'label sele, "%s-%s" % (resn, resi)',
  },
  {
    id: 'atom',
    label: 'Atom name',
    detail: 'e.g. CA, OG1',
    command: 'label sele, name',
  },
  {
    id: 'clear',
    label: 'Clear labels',
    detail: 'Remove label text',
    command: 'label sele, ""',
  },
];

export function SelectionHud() {
  const selection = useStudio((state) => state.selection);
  const objects = useStudio((state) => state.objects);
  const outliner = useStudio((state) => state.outliner);
  const [openMenu, setOpenMenu] = useState<OpenMenu | null>(null);
  const [saveName, setSaveName] = useState('');
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const selectionRow = outliner.find((row) => row.kind === 'selection');
  const currentColor = selectionRow?.color ?? null;
  const colorMixed = selectionRow?.colorMixed ?? false;
  const plddtAvailable = objects.some((object) => object.hasPlddt);
  const target = { kind: 'current-selection' } as const;

  const toggleMenu = (id: HudMenuId, anchor: HTMLElement) => {
    setSaveError(null);
    setOpenMenu((current) => (current?.id === id ? null : { id, anchor }));
  };

  const closeMenu = () => setOpenMenu(null);

  const handleSave = async (event: FormEvent) => {
    event.preventDefault();
    const name = saveName.trim();
    if (!name) {
      setSaveError('Enter a name for the selection.');
      return;
    }
    setSaving(true);
    setSaveError(null);
    try {
      await studioApi.saveSelectionAs(name);
      setSaving(false);
      closeMenu();
    } catch (error) {
      setSaving(false);
      setSaveError(error instanceof Error ? error.message : String(error));
    }
  };

  const runLabel = (command: string) => {
    closeMenu();
    void runCommandFromUi(command, 'gui');
  };

  return (
    <div className="ms-hud" role="toolbar" aria-label="Selection actions" data-testid="selection-hud">
      <span className="ms-hud__lead">
        <span className="ms-hud__dot" aria-hidden="true" />
        (sele)
      </span>
      <span className="ms-hud__counts">
        {selection.residueCount} res <span aria-hidden="true">·</span> {selection.atomCount} atoms
      </span>
      <span className="ms-hud__sep" aria-hidden="true" />
      <span
        className="ms-hud__live"
        role="status"
        aria-live="polite"
        aria-atomic="true"
      >{`Selection: ${selection.residueCount} residues, ${selection.atomCount} atoms.`}</span>

      <button
        type="button"
        className={classNames('ms-hud__btn', openMenu?.id === 'show' && 'is-open')}
        aria-haspopup="menu"
        aria-expanded={openMenu?.id === 'show'}
        aria-label="Show selection as"
        title="Show"
        onClick={(event) => toggleMenu('show', event.currentTarget)}
      >
        <Eye size={16} />
        <span className="ms-hud__btn-label">Show</span>
        <ChevronDown size={16} className="ms-hud__chevron" />
      </button>
      <button
        type="button"
        className={classNames('ms-hud__btn', openMenu?.id === 'hide' && 'is-open')}
        aria-haspopup="menu"
        aria-expanded={openMenu?.id === 'hide'}
        aria-label="Hide selection"
        title="Hide"
        onClick={(event) => toggleMenu('hide', event.currentTarget)}
      >
        <EyeOff size={16} />
        <span className="ms-hud__btn-label">Hide</span>
        <ChevronDown size={16} className="ms-hud__chevron" />
      </button>
      <button
        type="button"
        className={classNames('ms-hud__btn', openMenu?.id === 'color' && 'is-open')}
        aria-haspopup="menu"
        aria-expanded={openMenu?.id === 'color'}
        aria-label="Color selection"
        title="Color"
        onClick={(event) => toggleMenu('color', event.currentTarget)}
      >
        <Palette size={16} />
        <span className="ms-hud__btn-label">Color</span>
        <ChevronDown size={16} className="ms-hud__chevron" />
      </button>
      <button
        type="button"
        className={classNames('ms-hud__btn', openMenu?.id === 'label' && 'is-open')}
        aria-haspopup="menu"
        aria-expanded={openMenu?.id === 'label'}
        aria-label="Label selection"
        title="Label"
        onClick={(event) => toggleMenu('label', event.currentTarget)}
      >
        <Tag size={16} />
        <span className="ms-hud__btn-label">Label</span>
        <ChevronDown size={16} className="ms-hud__chevron" />
      </button>
      <button
        type="button"
        className="ms-hud__btn"
        title="Zoom to selection"
        aria-label="Zoom to selection"
        onClick={() => void safeCall(() => studioApi.focusTarget(target), 'Zoom to selection')}
      >
        <ZoomIn size={16} />
        <span className="ms-hud__btn-label">Zoom</span>
      </button>
      <button
        type="button"
        className={classNames('ms-hud__btn', openMenu?.id === 'save' && 'is-open')}
        aria-haspopup="dialog"
        aria-expanded={openMenu?.id === 'save'}
        aria-label="Save selection as named selection"
        title="Save as named selection"
        onClick={(event) => {
          setSaveName('');
          toggleMenu('save', event.currentTarget);
        }}
      >
        <BookmarkPlus size={16} />
        <span className="ms-hud__btn-label">Save as…</span>
      </button>
      <span className="ms-hud__sep" aria-hidden="true" />
      <button
        type="button"
        className="ms-hud__btn ms-hud__btn--close"
        title="Clear selection"
        aria-label="Clear selection"
        data-hud-clear="true"
        onClick={() => void safeCall(() => studioApi.clearSelection(), 'Clear selection')}
      >
        <X size={16} />
      </button>

      {openMenu?.id === 'show' ? (
        <Popover
          anchor={openMenu.anchor}
          onClose={closeMenu}
          placement="top-start"
          role="menu"
          ariaLabel="Show selection as"
          width={264}
          className="ms-popover--flush"
        >
          <div className="ms-menu__heading">Show selection as</div>
          <div className="ms-menu">
            {REP_INFO.map((rep) => (
              <button
                key={rep.kind}
                type="button"
                role="menuitem"
                className="ms-menu__item"
                onClick={() => {
                  closeMenu();
                  void safeCall(() => studioApi.showRep(target, rep.kind), 'Show representation');
                }}
              >
                <span className="ms-menu__icon">
                  <RepGlyph kind={rep.kind} size={16} />
                </span>
                <span className="ms-menu__label">{rep.label}</span>
                <span className="ms-menu__detail">{rep.hint}</span>
              </button>
            ))}
          </div>
        </Popover>
      ) : null}

      {openMenu?.id === 'hide' ? (
        <Popover
          anchor={openMenu.anchor}
          onClose={closeMenu}
          placement="top-start"
          role="menu"
          ariaLabel="Hide selection"
          width={224}
          className="ms-popover--flush"
        >
          <div className="ms-menu__heading">Hide</div>
          <div className="ms-menu">
            <button
              type="button"
              role="menuitem"
              className="ms-menu__item"
              onClick={() => {
                closeMenu();
                void safeCall(() => studioApi.hideEverything(target), 'Hide selection');
              }}
            >
              <span className="ms-menu__icon">
                <EyeOff size={16} />
              </span>
              <span className="ms-menu__label">Hide everything</span>
            </button>
            <hr className="ms-menu__divider" />
            {REP_INFO.map((rep) => (
              <button
                key={rep.kind}
                type="button"
                role="menuitem"
                className="ms-menu__item"
                onClick={() => {
                  closeMenu();
                  void safeCall(() => studioApi.hideRep(target, rep.kind), 'Hide representation');
                }}
              >
                <span className="ms-menu__icon">
                  <RepGlyph kind={rep.kind} size={16} />
                </span>
                <span className="ms-menu__label">Hide {rep.label.toLowerCase()}</span>
              </button>
            ))}
          </div>
        </Popover>
      ) : null}

      {openMenu?.id === 'color' ? (
        <Popover
          anchor={openMenu.anchor}
          onClose={closeMenu}
          placement="top"
          role="menu"
          ariaLabel="Color selection"
          width={248}
        >
          <ColorMenuContent
            heading="Color (sele)"
            currentColor={currentColor}
            colorMixed={colorMixed}
            plddtAvailable={plddtAvailable}
            onPickColor={(color) => {
              closeMenu();
              void safeCall(() => studioApi.setColor(target, color), 'Color selection');
            }}
            onPickTheme={(theme) => {
              closeMenu();
              void safeCall(() => studioApi.setColor(target, theme), 'Color selection');
            }}
          />
        </Popover>
      ) : null}

      {openMenu?.id === 'label' ? (
        <Popover
          anchor={openMenu.anchor}
          onClose={closeMenu}
          placement="top-start"
          role="menu"
          ariaLabel="Label selection"
          width={268}
          className="ms-popover--flush"
        >
          <div className="ms-menu__heading">Label selection</div>
          <div className="ms-menu">
            {LABEL_ACTIONS.map((action) => (
              <button
                key={action.id}
                type="button"
                role="menuitem"
                className="ms-menu__item"
                onClick={() => runLabel(action.command)}
              >
                <span className="ms-menu__icon">
                  <Tag size={16} />
                </span>
                <span className="ms-menu__label">{action.label}</span>
                <span className="ms-menu__detail">{action.detail}</span>
              </button>
            ))}
          </div>
          <p className="ms-hud__menu-note">Runs label on (sele) through the command layer.</p>
        </Popover>
      ) : null}

      {openMenu?.id === 'save' ? (
        <Popover
          anchor={openMenu.anchor}
          onClose={closeMenu}
          placement="top"
          width={288}
          ariaLabel="Save selection as named selection"
        >
          <form className="ms-pop-form" onSubmit={handleSave}>
            <span className="ms-pop-form__title">Save selection as</span>
            <input
              className="ms-input ms-input--mono"
              value={saveName}
              onChange={(event) => {
                setSaveName(event.target.value);
                if (saveError) setSaveError(null);
              }}
              placeholder="e.g. binding_site"
              aria-label="Selection name"
              data-autofocus
              disabled={saving}
              spellCheck={false}
              autoComplete="off"
            />
            {saveError ? (
              <p className="ms-error-text" role="alert">
                {saveError}
              </p>
            ) : (
              <p className="ms-hint">Stores {selection.atomCount} atoms / {selection.residueCount} residues.</p>
            )}
            <div className="ms-pop-form__actions">
              <button type="button" className="ms-btn ms-btn--ghost ms-btn--sm" onClick={closeMenu}>
                Cancel
              </button>
              <button type="submit" className="ms-btn ms-btn--primary ms-btn--sm" disabled={saving}>
                {saving ? 'Saving…' : 'Save selection'}
              </button>
            </div>
          </form>
        </Popover>
      ) : null}
    </div>
  );
}
