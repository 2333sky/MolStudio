import { registerTmolRailExtension, TMOL_EXTENSION_ID } from '@/tmol/register';
import { ELECTROSTATICS_EXTENSION_ID, registerElectrostaticsRailExtension } from '@/graphics/electrostatics/register';
import { ensureElectrostaticsWatcher } from '@/graphics/electrostatics/controller';
import { HYDROPHOBICITY_RAIL_ID, registerHydrophobicityRailExtension } from '@/graphics/hydrophobicity/register';
import { registerSideViewRailExtension } from '@/graphics/sideView/register';
import { ExtensionHost, tmolEnabled } from './extensionHost';

const host = new ExtensionHost();

export function registerBuiltinRailExtensions(): void {
  if (tmolEnabled) host.enable({ id: TMOL_EXTENSION_ID, activate: registerTmolRailExtension });
  host.enable({ id: HYDROPHOBICITY_RAIL_ID, activate: registerHydrophobicityRailExtension });
  host.enable({ id: 'side-view', activate: registerSideViewRailExtension });
  host.enable({ id: ELECTROSTATICS_EXTENSION_ID, activate: registerElectrostaticsRailExtension });
  ensureElectrostaticsWatcher();
}

export function disposeBuiltinExtensions(): void {
  host.dispose();
}
