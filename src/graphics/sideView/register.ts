import { ScanLine } from 'lucide-react';
import { lazyRailPanel, registerRailExtension } from '@/app/railExtensions';

export const SIDE_VIEW_EXTENSION_ID = 'side-view';

export function registerSideViewRailExtension(): () => void {
  return registerRailExtension({
    id: SIDE_VIEW_EXTENSION_ID,
    label: 'Side View',
    hint: 'Camera frustum and clipping navigator',
    icon: ScanLine,
    group: 'view',
    order: 20,
    keywords: ['side view', 'frustum', 'camera', 'clipping', 'slab', 'chimera'],
    panel: lazyRailPanel(() => import('./SideViewPanel')),
  });
}
