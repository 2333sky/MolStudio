/** Rail extension registration for electrostatic potential surfaces (PR-E4b). */
import { Zap } from 'lucide-react';
import { lazyRailPanel, registerRailExtension } from '@/app/railExtensions';

export const ELECTROSTATICS_EXTENSION_ID = 'electrostatics-surface';

export function registerElectrostaticsRailExtension(): () => void {
  return registerRailExtension({
    id: ELECTROSTATICS_EXTENSION_ID,
    label: 'Electrostatics',
    hint: 'Electrostatic potential surface (APBS PDB2PQR service)',
    icon: Zap,
    group: 'analyze',
    order: 210,
    keywords: [
      'electrostatics',
      'electrostatic',
      'potential',
      'surface',
      'apbs',
      'pdb2pqr',
      'dx',
      'opendx',
      'poisson-boltzmann',
    ],
    panel: lazyRailPanel(() => import('./ElectrostaticsPanel')),
  });
}
