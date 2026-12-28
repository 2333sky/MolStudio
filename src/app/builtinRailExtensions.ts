import { registerTmolRailExtension, TMOL_EXTENSION_ID } from '@/tmol/register';
import { registerSideViewRailExtension } from '@/graphics/sideView/register';
import { ExtensionHost, tmolEnabled } from './extensionHost';

const host = new ExtensionHost();

export function registerBuiltinRailExtensions(): void {
  if (tmolEnabled) host.enable({ id: TMOL_EXTENSION_ID, activate: registerTmolRailExtension });
  host.enable({ id: 'side-view', activate: registerSideViewRailExtension });
}

export function disposeBuiltinExtensions(): void {
  host.dispose();
}
