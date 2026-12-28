import { Droplets } from 'lucide-react';
import { lazyRailPanel, registerRailExtension } from '@/app/railExtensions';

export const HYDROPHOBICITY_RAIL_ID = 'hydrophobicity-surface';

/** Registers the Kyte–Doolittle hydrophobicity tool on the left rail (idempotent per session). */
export function registerHydrophobicityRailExtension(): () => void {
  return registerRailExtension({
    id: HYDROPHOBICITY_RAIL_ID,
    label: 'Hydrophobicity',
    hint: 'Kyte–Doolittle residue hydrophobicity surface',
    icon: Droplets,
    group: 'view',
    order: 115,
    keywords: ['hydrophobicity', 'hydropathy', 'kyte-doolittle', 'surface property', 'kd', 'amphipathic'],
    panel: lazyRailPanel(
      () => import('@/graphics/surfaceProperties/hydrophobicity/HydrophobicityPanel'),
    ),
  });
}
