import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Mol* 5.14's PickHelper.asyncIdentify() renders synchronously (setting dirty = false)
// and then starts a non-blocking PBO read (setting buffers.ready = false). Until
// Canvas3dInteractionHelper.tick() resolves that fence, a synchronous identify() call
// sees dirty === false, skips buffers.read(), and reads unready buffers that return
// -1 for every pixel. Guard sync identify() on buffers.ready as well so a pending or
// failed hover async pick never makes canvas3d.identify() blind.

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

let changed = false;
for (const rel of targets) {
  const path = resolve(root, rel);
  if (!existsSync(path)) {
    if (rel.includes('/commonjs/')) continue;
    throw new Error(`[patch-molstar-pick] Expected Mol* file not found: ${rel}`);
  }
  const source = readFileSync(path, 'utf8');
  if (source.includes(replacement)) continue;
  if (!source.includes(anchor)) {
    throw new Error(`[patch-molstar-pick] Unrecognized PickHelper.identify implementation in ${rel}; review the Mol* patch before upgrading.`);
  }
  writeFileSync(path, source.replace(anchor, replacement), 'utf8');
  changed = true;
}

if (changed) {
  // Invalidate Vite's pre-bundled Mol* cache so dev/E2E servers pick up the patch.
  rmSync(resolve(root, 'node_modules/.vite'), { recursive: true, force: true });
}
