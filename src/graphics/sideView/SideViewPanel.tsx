import type { RailPanelProps } from '@/app/railExtensions';

export function SideViewPanel({ onClose }: RailPanelProps) {
  return (
    <section className="ms-tool-panel" role="dialog" aria-modal="false" aria-label="Side View panel" data-testid="side-view-panel">
      <header className="ms-tool-panel__header">
        <h2 className="ms-tool-panel__title">Side View</h2>
        <button type="button" onClick={onClose}>Close</button>
      </header>
    </section>
  );
}

export default SideViewPanel;
