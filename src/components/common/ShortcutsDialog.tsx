import { Fragment } from 'react';
import { Kbd } from '@astryxdesign/core/Kbd';
import { MOUSE_PRESET_LABEL } from '@/domain/constants';
import type { MousePreset } from '@/domain/types';
import { useStudio } from '@/stores/studioStore';
import { Modal } from './Modal';

interface ShortcutEntry {
  keysLabel: string;
  caps: readonly string[];
  label: string;
  description: string;
}

interface ShortcutGroup {
  title: string;
  items: readonly ShortcutEntry[];
}

/** Mirrors MOUSE_PRESET_DETAIL in Viewport.tsx (kept local to avoid pulling viewport code). */
const MOUSE_PRESET_DETAIL: Record<MousePreset, string> = {
  modern: 'Click selects residue (sele) + native focus/interactions · blank click clears · Shift+click adds',
  pymol: 'Click toggles (sele) · blank click clears · double-click (250 ms) rolls back and focuses',
};

const SHORTCUT_GROUPS: readonly ShortcutGroup[] = [
  {
    title: 'Command & help',
    items: [
      {
        keysLabel: 'Cmd/Ctrl + K',
        caps: ['mod+k'],
        label: 'Palette',
        description: 'Open command palette (structures, tools, commands)',
      },
      {
        keysLabel: '/',
        caps: ['/'],
        label: 'Command bar',
        description: 'Focus the PyMOL> command bar',
      },
      {
        keysLabel: '?',
        caps: ['?'],
        label: 'Shortcuts',
        description: 'Show / hide keyboard shortcuts',
      },
      {
        keysLabel: 'Escape',
        caps: ['esc'],
        label: 'Close / exit',
        description: 'Close active menu, modal, or tool',
      },
    ],
  },
  {
    title: 'Edit & tools',
    items: [
      {
        keysLabel: 'Cmd/Ctrl + Z',
        caps: ['mod+z'],
        label: 'Undo',
        description: 'Undo last action',
      },
      {
        keysLabel: 'Cmd/Ctrl + Shift + Z / Y',
        caps: ['mod+shift+z', 'mod+y'],
        label: 'Redo',
        description: 'Redo action (also Ctrl+Y)',
      },
      {
        keysLabel: 'Cmd/Ctrl + S',
        caps: ['mod+s'],
        label: 'Save project',
        description: 'Export / save project JSON',
      },
      {
        keysLabel: 'S',
        caps: ['s'],
        label: 'Pick tool',
        description: 'Toggle Pick selection tool',
      },
    ],
  },
];

type MouseZone = 'left' | 'right' | 'wheel';
type MouseAction = 'rotate' | 'pan' | 'scroll' | 'click';

/** Flat vector mouse diagram: highlights the active button/wheel plus one motion glyph. */
function MouseDiagram({ zone, action }: { zone: MouseZone; action: MouseAction }) {
  return (
    <svg className="ms-shortcuts-mouse__svg" viewBox="0 0 32 36" width="28" height="32" aria-hidden="true">
      <rect x="6" y="3.5" width="20" height="29" rx="9" fill="var(--ms-bg-1)" stroke="var(--ms-border-2)" strokeWidth="1.4" />
      {zone === 'left' ? (
        <path d="M14.2 4.8A8 8 0 0 0 7.3 12v4.5h6.9V4.8Z" fill="var(--ms-accent)" />
      ) : null}
      {zone === 'right' ? (
        <path d="M17.8 4.8A8 8 0 0 1 24.7 12v4.5h-6.9V4.8Z" fill="var(--ms-accent)" />
      ) : null}
      <path d="M16 3.5v13" stroke="var(--ms-border-2)" strokeWidth="1.2" />
      {zone === 'wheel' ? (
        <rect x="14.3" y="6.5" width="3.4" height="6.5" rx="1.7" fill="var(--ms-accent)" />
      ) : null}
      {action === 'rotate' ? (
        <g fill="none" stroke="var(--ms-accent-strong)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
          <path d="M24.5 21.5a5.5 5.5 0 1 1-1.2 8.2" />
          <path d="M24.8 18.2v3.7h-3.7" />
        </g>
      ) : null}
      {action === 'pan' ? (
        <g fill="none" stroke="var(--ms-accent-strong)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
          <path d="M20 28h9M22 25.5 19.5 28l2.5 2.5M27 25.5l2.5 2.5-2.5 2.5" />
        </g>
      ) : null}
      {action === 'scroll' ? (
        <g fill="none" stroke="var(--ms-accent-strong)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
          <path d="M28 8v11M25.8 10.2 28 8l2.2 2.2M25.8 16.8 28 19l2.2-2.2" />
        </g>
      ) : null}
      {action === 'click' ? (
        <path
          d="M21.5 19.5 30 23.4l-3.5 1.4-1.8 3.7-3.2-9Z"
          fill="var(--ms-accent)"
          stroke="var(--ms-bg-1)"
          strokeWidth="1"
          strokeLinejoin="round"
        />
      ) : null}
    </svg>
  );
}

export function ShortcutsDialog({
  onClose,
  mousePreset,
}: {
  onClose: () => void;
  mousePreset?: MousePreset;
}) {
  const storePreset = useStudio((s) => s.profile.mousePreset);
  const preset = mousePreset ?? storePreset ?? 'modern';

  const gestures: ReadonlyArray<{
    key: string;
    zone: MouseZone;
    action: MouseAction;
    label: string;
    binding: string;
    hint: string;
  }> = [
    {
      key: 'rotate',
      zone: 'left',
      action: 'rotate',
      label: 'Rotate',
      binding: 'Left-drag',
      hint: 'Drag with the left mouse button to rotate the view',
    },
    {
      key: 'pan',
      zone: 'right',
      action: 'pan',
      label: 'Pan',
      binding: 'Right / Middle / Shift',
      hint: 'Right-drag, middle-drag, Shift+left-drag or Ctrl+left-drag to pan',
    },
    {
      key: 'zoom',
      zone: 'wheel',
      action: 'scroll',
      label: 'Zoom',
      binding: 'Scroll wheel',
      hint: 'Scroll the mouse wheel to zoom in and out',
    },
    {
      key: 'select',
      zone: 'left',
      action: 'click',
      label: preset === 'pymol' ? 'Toggle' : 'Select',
      binding: 'Left-click',
      hint: MOUSE_PRESET_DETAIL[preset],
    },
  ];

  return (
    <Modal title="Keyboard shortcuts" onClose={onClose} width={600} className="ms-shortcuts-modal">
      <div className="ms-shortcuts" data-testid="shortcuts-modal">
        <div className="ms-shortcuts__grid">
          {SHORTCUT_GROUPS.map((group) => (
            <section key={group.title} className="ms-shortcuts__card" aria-label={group.title}>
              <h3 className="ms-shortcuts__heading">{group.title}</h3>
              <ul className="ms-shortcuts__list">
                {group.items.map((item) => (
                  <li key={item.keysLabel} className="ms-shortcuts__row" title={item.description}>
                    <span className="ms-shortcuts__label">{item.label}</span>
                    <span className="ms-shortcuts__keys">
                      <span className="ms-sr-only">{item.keysLabel}</span>
                      <span className="ms-shortcuts__caps" aria-hidden="true">
                        {item.caps.map((cap, index) => (
                          <Fragment key={cap}>
                            {index > 0 ? <span className="ms-shortcuts__sep">/</span> : null}
                            <Kbd keys={cap} className="ms-shortcuts__kbd" />
                          </Fragment>
                        ))}
                      </span>
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>

        <section className="ms-shortcuts__card ms-shortcuts__mouse" aria-label="Mouse controls">
          <div className="ms-shortcuts__mouse-head">
            <h3 className="ms-shortcuts__heading">Mouse</h3>
            <span className="ms-shortcuts__preset">{MOUSE_PRESET_LABEL[preset]}</span>
          </div>
          <ul className="ms-shortcuts__gestures">
            {gestures.map((gesture) => (
              <li key={gesture.key} className="ms-shortcuts-mouse" title={gesture.hint}>
                <span className="ms-shortcuts-mouse__diagram">
                  <MouseDiagram zone={gesture.zone} action={gesture.action} />
                </span>
                <span className="ms-shortcuts-mouse__text">
                  <span className="ms-shortcuts-mouse__label">{gesture.label}</span>
                  <span className="ms-shortcuts-mouse__binding">{gesture.binding}</span>
                </span>
              </li>
            ))}
          </ul>
        </section>
      </div>
    </Modal>
  );
}
