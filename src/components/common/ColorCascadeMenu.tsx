import { useMemo, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { Check, ChevronLeft, ChevronRight, CircleAlert } from 'lucide-react';
import type { ColorMenuNode } from './colorMenuTree';

function isLightColor(hex: string): boolean {
  const v = hex.replace('#', '');
  if (v.length !== 6) return false;
  const r = parseInt(v.slice(0, 2), 16);
  const g = parseInt(v.slice(2, 4), 16);
  const b = parseInt(v.slice(4, 6), 16);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 150;
}

interface Level {
  title: string;
  nodes: ColorMenuNode[];
}

interface ColorCascadeMenuProps {
  nodes: ColorMenuNode[];
  heading: string;
  currentColor: string | null;
  colorMixed?: boolean;
  feedback?: string | null;
  onDone: () => void;
}

/**
 * Drill-down cascade renderer for the PyMOL C menu. Each submenu opens its own
 * level with a breadcrumb back control, mirroring PyMOL's nested flyouts while
 * staying usable inside a fixed-width popover on any viewport.
 */
export function ColorCascadeMenu({
  nodes,
  heading,
  currentColor,
  colorMixed = false,
  feedback,
  onDone,
}: ColorCascadeMenuProps) {
  const [stack, setStack] = useState<Level[]>([{ title: heading, nodes }]);
  const level = stack[stack.length - 1];
  const depth = stack.length - 1;
  const activeHex = currentColor?.toLowerCase() ?? null;

  const push = (node: Extract<ColorMenuNode, { type: 'submenu' }>) =>
    setStack((s) => [...s, { title: node.title, nodes: node.children }]);
  const pop = () => setStack((s) => (s.length > 1 ? s.slice(0, -1) : s));

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      if (depth > 0) pop();
      else onDone();
    } else if (event.key === 'Backspace' || event.key === 'ArrowLeft') {
      if (depth > 0) {
        event.preventDefault();
        pop();
      }
    }
  };

  const body = useMemo(
    () =>
      level.nodes.map((node, index) => {
        if (node.type === 'separator') {
          return <div key={`sep:${index}`} className="ms-cmenu__divider" role="separator" />;
        }
        if (node.type === 'submenu') {
          return (
            <button
              key={node.id}
              type="button"
              role="menuitem"
              className="ms-cmenu__item ms-cmenu__item--parent"
              aria-haspopup="true"
              title={node.hint}
              onClick={() => push(node)}
            >
              {node.hex ? (
                <span className="ms-cmenu__swatch" style={{ background: node.hex }} aria-hidden="true" />
              ) : (
                <span className="ms-cmenu__swatch ms-cmenu__swatch--empty" aria-hidden="true" />
              )}
              <span className="ms-cmenu__label">{node.label}</span>
              <ChevronRight size={15} className="ms-cmenu__chevron" aria-hidden="true" />
            </button>
          );
        }
        const active = Boolean(node.hex) && activeHex === node.hex!.toLowerCase() && !colorMixed;
        const isColor = Boolean(node.hex && node.code);
        return (
          <button
            key={node.id}
            type="button"
            role="menuitem"
            className={active ? 'ms-cmenu__item is-active' : 'ms-cmenu__item'}
            disabled={node.disabled}
            aria-label={isColor ? `Color ${node.label}` : node.label}
            aria-pressed={isColor ? active : undefined}
            title={node.hint}
            data-color={node.code ? node.label.toLowerCase().replace(/\s+/g, '_') : undefined}
            onClick={() => {
              node.run();
              onDone();
            }}
          >
            {node.hex ? (
              <span className="ms-cmenu__swatch" style={{ background: node.hex }} aria-hidden="true">
                {active ? (
                  <Check size={11} strokeWidth={3} style={{ color: isLightColor(node.hex) ? '#04151d' : '#ffffff' }} />
                ) : null}
              </span>
            ) : (
              <span className="ms-cmenu__swatch ms-cmenu__swatch--empty" aria-hidden="true" />
            )}
            {node.code ? <span className="ms-cmenu__code">{node.code}</span> : null}
            <span className="ms-cmenu__label">{node.label}</span>
          </button>
        );
      }),
    [level, activeHex, colorMixed, onDone],
  );

  return (
    <div className="ms-cmenu" role="menu" aria-label={heading} onKeyDown={onKeyDown}>
      <div className="ms-cmenu__head">
        {depth > 0 ? (
          <button
            type="button"
            className="ms-cmenu__back"
            aria-label="Back to previous menu"
            title="Back"
            onClick={pop}
          >
            <ChevronLeft size={16} />
          </button>
        ) : null}
        <span className="ms-cmenu__title">{level.title}</span>
        {depth === 0 && colorMixed ? (
          <span className="ms-cmenu__mixed" title="Selection spans multiple colors">
            <span className="ms-cmenu__mixed-ring" /> Mixed
          </span>
        ) : null}
      </div>
      <div className="ms-cmenu__level" key={depth}>
        {body}
      </div>
      {feedback ? (
        <p className="ms-error-text ms-cmenu__feedback" role="alert">
          <CircleAlert size={16} /> {feedback}
        </p>
      ) : null}
    </div>
  );
}