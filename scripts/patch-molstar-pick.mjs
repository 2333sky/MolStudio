import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Mol* 5.14's PickHelper.asyncIdentify() renders synchronously (setting dirty = false)
// and then starts a non-blocking PBO read (setting buffers.ready = false). Until
// Canvas3dInteractionHelper.tick() resolves that fence, a synchronous identify() call
// sees dirty === false, skips buffers.read(), and reads unready buffers that return
// -1 for every pixel. Guard sync identify() on buffers.ready as well so a pending or
// failed hover async pick never makes canvas3d.identify() blind.

export const EXPECTED_MOLSTAR_VERSION = '5.14.0';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const targets = [
  'node_modules/molstar/lib/mol-canvas3d/helper/pick-helper.js',
  'node_modules/molstar/lib/commonjs/mol-canvas3d/helper/pick-helper.js',
];

const anchor = `    identify(x, y, camera, frame) {
        this.prepare();
        if (this.dirty) {`;
const replacement = `    identify(x, y, camera, frame) {
        this.prepare();
        if (this.dirty || !this.buffers.ready) {`;

const verifyOnly = process.argv.includes('--verify');

const pkgPath = resolve(root, 'node_modules/molstar/package.json');
if (!existsSync(pkgPath)) {
  throw new Error('[patch-molstar-pick] node_modules/molstar/package.json not found; run npm ci first.');
}
const molstarVersion = JSON.parse(readFileSync(pkgPath, 'utf8')).version;
if (molstarVersion !== EXPECTED_MOLSTAR_VERSION) {
  throw new Error(
    `[patch-molstar-pick] Refusing to patch/verify molstar@${molstarVersion}: PickHelper.identify patch was reviewed for ${EXPECTED_MOLSTAR_VERSION}. Re-review PickHelper.identify and update scripts/patch-molstar-pick.mjs before upgrading Mol*.`,
  );
}

let changed = false;
for (const rel of targets) {
  const path = resolve(root, rel);
  if (!existsSync(path)) {
    throw new Error(`[patch-molstar-pick] Expected Mol* target file not found: ${rel}`);
  }
  const source = readFileSync(path, 'utf8');
  if (source.includes(replacement)) continue;
  if (verifyOnly) {
    throw new Error(`[patch-molstar-pick] --verify failed: ${rel} is not patched with "${replacement.trim()}".`);
  }
  if (!source.includes(anchor)) {
    throw new Error(`[patch-molstar-pick] Unrecognized PickHelper.identify implementation in ${rel}; review the Mol* patch before upgrading.`);
  }
  writeFileSync(path, source.replace(anchor, replacement), 'utf8');
  changed = true;
}

if (changed && !verifyOnly) {
  // Invalidate Vite's pre-bundled Mol* cache so dev/E2E servers pick up the patch.
  rmSync(resolve(root, 'node_modules/.vite'), { recursive: true, force: true });
}
