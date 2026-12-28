import { registerTmolRailExtension, TMOL_EXTENSION_ID } from '@/tmol/register';
import { HYDROPHOBICITY_RAIL_ID, registerHydrophobicityRailExtension } from '@/graphics/hydrophobicity/register';
import { ExtensionHost, tmolEnabled } from './extensionHost';

const host = new ExtensionHost();

export function registerBuiltinRailExtensions(): void {
  if (tmolEnabled) host.enable({ id: TMOL_EXTENSION_ID, activate: registerTmolRailExtension });
  host.enable({ id: HYDROPHOBICITY_RAIL_ID, activate: registerHydrophobicityRailExtension });
}

export function disposeBuiltinExtensions(): void {
  host.dispose();
}
