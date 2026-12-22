/**
 * Bootstrap for the rail extensions that ship with MolStudio.
 *
 * `src/app/railExtensions.ts` registers nothing at import time, so the app
 * calls this once from `main.tsx`. Each tool keeps its own registration
 * function; adding a built-in tool means one more call here.
 */

import { registerTmolRailExtension } from '@/tmol/register';

let registered = false;

export function registerBuiltinRailExtensions(): void {
  if (registered) return;
  registered = true;
  registerTmolRailExtension();
}
