/**
 * Registration of the TMol rail tool.
 *
 * The panel is code-split: registering, reading the registry and rendering the
 * rail never fetch the chunk, only the first render of the panel does.
 */

import { FlaskConical } from 'lucide-react';
import { lazyRailPanel, registerRailExtension } from '@/app/railExtensions';

export const TMOL_EXTENSION_ID = 'tmol';

export function registerTmolRailExtension(): () => void {
  return registerRailExtension({
    id: TMOL_EXTENSION_ID,
    label: 'TMol',
    hint: 'Rosetta energy, packing and mutation',
    icon: FlaskConical,
    group: 'analyze',
    order: 120,
    badge: 'EXT',
    keywords: [
      'tmol',
      'rosetta',
      'energy',
      'score',
      'repack',
      'minimize',
      'mutate',
      'packing',
      'molbridge',
    ],
    panel: lazyRailPanel(() => import('@/components/tmol/TmolPanel')),
  });
}
