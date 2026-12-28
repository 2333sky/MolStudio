import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { PickHelper as PickHelperESM } from 'molstar/lib/mol-canvas3d/helper/pick-helper.js';
import { PickHelper as PickHelperCJS } from 'molstar/lib/commonjs/mol-canvas3d/helper/pick-helper.js';

type PickHelperProto = {
  prototype: object;
};

const implementations: Array<[string, PickHelperProto]> = [
  ['ESM', PickHelperESM as unknown as PickHelperProto],
  ['CJS', PickHelperCJS as unknown as PickHelperProto],
];

function makePickHelper(Proto: PickHelperProto, state: { dirty: boolean; ready: boolean }) {
  const hit = { kind: 'object', objectId: 7 };
  const finalizePrograms = vi.fn();

  const helper = Object.assign(Object.create(Proto.prototype), {
    webgl: {
      isContextLost: false,
      resources: { finalizePrograms },
    },
    pickRatio: 1,
    pickPass: { pickRatio: 1 },
    viewport: { x: 0, y: 0, width: 100, height: 100 },
    spiral: [[0, 0]],
    dirty: state.dirty,
    buffers: { ready: state.ready, read: () => undefined },
  }) as {
    dirty: boolean;
    buffers: { ready: boolean; read: () => void };
    render: (camera: unknown, frame?: number) => void;
    getPickData: (x: number, y: number, camera: unknown) => unknown;
    identify: (x: number, y: number, camera: unknown, frame?: number) => unknown;
  };

  const read = vi.fn(function (this: typeof helper) {
    this.buffers.ready = true;
  });
  const render = vi.fn(function (this: typeof helper) {
    this.dirty = false;
  });
  helper.buffers.read = read.bind(helper);
  helper.render = render.bind(helper);
  helper.getPickData = function (this: typeof helper) {
    // Mirrors PickBuffers.getId(): unready PBO buffers return -1 (no hit).
    return this.buffers.ready ? hit : undefined;
  };

  return { helper, hit, finalizePrograms, read, render };
}

describe('Mol* PickHelper sync identify while async PBO read is pending (postinstall patch)', () => {
  it.each(implementations)('%s: patches PickHelper.identify to also check buffers.ready', (_label, Proto) => {
    const method = Proto.prototype as { identify: (...args: unknown[]) => unknown };
    const source = method.identify.toString();
    expect(source).toContain('if (this.dirty || !this.buffers.ready)');
  });

  it('postinstall script targets both ESM and CJS Mol* builds and is idempotent', () => {
    const script = readFileSync(resolve(process.cwd(), 'scripts/patch-molstar-pick.mjs'), 'utf8');
    expect(script).toContain('node_modules/molstar/lib/mol-canvas3d/helper/pick-helper.js');
    expect(script).toContain('node_modules/molstar/lib/commonjs/mol-canvas3d/helper/pick-helper.js');
    expect(script).toContain('this.dirty || !this.buffers.ready');
    // CJS must not be silently skipped when missing, and version upgrades must fail loudly.
    expect(script).not.toContain("rel.includes('/commonjs/')");
    expect(script).toContain('5.14.0');
    expect(script).toContain('EXPECTED_MOLSTAR_VERSION');
  });

  it('--verify passes on installed ESM and CJS Mol* builds and matches pinned Mol* version', () => {
    const pkg = JSON.parse(readFileSync(resolve(process.cwd(), 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    };
    // CI runs `npm ci` (postinstall enforces patch + version) and `npm test` (pretest verifies ESM+CJS).
    expect(pkg.scripts.postinstall).toBe('node scripts/patch-molstar-pick.mjs');
    expect(pkg.scripts.pretest).toBe('node scripts/patch-molstar-pick.mjs --verify');

    const molstarPkg = JSON.parse(readFileSync(resolve(process.cwd(), 'node_modules/molstar/package.json'), 'utf8')) as {
      version: string;
    };
    expect(molstarPkg.version).toBe('5.14.0');
    expect(() =>
      execFileSync(process.execPath, ['scripts/patch-molstar-pick.mjs', '--verify'], {
        cwd: process.cwd(),
        stdio: 'pipe',
      }),
    ).not.toThrow();
  });

  it('refuses missing/unpatched CJS targets and non-5.14.0 Mol* versions in an isolated tree', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'molstar-pick-patch-'));
    try {
      const scriptPath = join(tmp, 'scripts/patch-molstar-pick.mjs');
      mkdirSync(dirname(scriptPath), { recursive: true });
      copyFileSync(resolve(process.cwd(), 'scripts/patch-molstar-pick.mjs'), scriptPath);

      const pkgDir = join(tmp, 'node_modules/molstar');
      const relTargets = [
        'lib/mol-canvas3d/helper/pick-helper.js',
        'lib/commonjs/mol-canvas3d/helper/pick-helper.js',
      ];
      const unpatched = [
        '    identify(x, y, camera, frame) {',
        '        this.prepare();',
        '        if (this.dirty) {',
        '            this.render();',
        '        }',
        '    }',
        '',
      ].join('\n');
      const patched = unpatched.replace('if (this.dirty) {', 'if (this.dirty || !this.buffers.ready) {');

      const writePkg = (version: string) => {
        mkdirSync(pkgDir, { recursive: true });
        writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ version }), 'utf8');
      };
      const writeTargets = (contents: string) => {
        for (const rel of relTargets) {
          const full = join(pkgDir, rel);
          mkdirSync(dirname(full), { recursive: true });
          writeFileSync(full, contents, 'utf8');
        }
      };
      const run = (...extra: string[]) =>
        execFileSync(process.execPath, [scriptPath, ...extra], { cwd: tmp, stdio: 'pipe' });

      writePkg('5.14.0');
      writeTargets(unpatched);
      // Normal run patches BOTH ESM and CJS, then --verify passes read-only.
      run();
      expect(readFileSync(join(pkgDir, relTargets[1]), 'utf8')).toBe(patched);
      run('--verify');

      // Missing CJS file must fail --verify (never silently skipped).
      rmSync(join(pkgDir, relTargets[1]));
      expect(() => run('--verify')).toThrow();

      // Unpatched CJS file must fail --verify.
      writeFileSync(join(pkgDir, relTargets[1]), unpatched, 'utf8');
      expect(() => run('--verify')).toThrow();

      // Wrong Mol* version must fail both --verify and patch mode before touching files.
      writePkg('5.15.0');
      writeTargets(patched);
      expect(() => run('--verify')).toThrow();
      expect(() => run()).toThrow();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it.each(implementations)('%s: re-renders and reads synchronously when asyncIdentify left buffers unready', (_label, Proto) => {
    // asyncIdentify() already rendered (dirty=false) and started asyncRead (ready=false),
    // but Canvas3dInteractionHelper has not resolved the fence yet.
    const { helper, hit, finalizePrograms, read, render } = makePickHelper(Proto, { dirty: false, ready: false });
    const result = helper.identify(10, 20, {}, 1);
    expect(result).toBe(hit);
    expect(render).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledTimes(1);
    expect(finalizePrograms).toHaveBeenCalledWith(['pick'], true);
    expect(helper.buffers.ready).toBe(true);
  });

  it.each(implementations)('%s: skips redundant render/read when clean and ready', (_label, Proto) => {
    const { helper, hit, read, render } = makePickHelper(Proto, { dirty: false, ready: true });
    const result = helper.identify(10, 20, {}, 1);
    expect(result).toBe(hit);
    expect(render).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });

  it.each(implementations)('%s: still renders and reads when dirty', (_label, Proto) => {
    const { helper, hit, read, render } = makePickHelper(Proto, { dirty: true, ready: true });
    const result = helper.identify(10, 20, {}, 1);
    expect(result).toBe(hit);
    expect(render).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledTimes(1);
  });
});

const PATCHED_CONDITION = 'if (this.dirty || !this.buffers.ready) {';
const UNPATCHED_CONDITION = 'if (this.dirty) {';
const REAL_ANCHOR = [
  '    identify(x, y, camera, frame) {',
  '        this.prepare();',
  '        if (this.dirty) {',
].join('\n');
const REAL_REPLACEMENT = REAL_ANCHOR.replace(UNPATCHED_CONDITION, PATCHED_CONDITION);

const REAL_TARGET_RELS = [
  'node_modules/molstar/lib/mol-canvas3d/helper/pick-helper.js',
  'node_modules/molstar/lib/commonjs/mol-canvas3d/helper/pick-helper.js',
] as const;

type ExtractedIdentify = (
  this: Record<string, unknown>,
  x: number,
  y: number,
  camera: unknown,
  frame?: number,
) => unknown;

function readRealUnpatchedAndPatched() {
  return REAL_TARGET_RELS.map((rel, index) => {
    const patched = readFileSync(resolve(process.cwd(), rel), 'utf8');
    expect(patched).toContain(REAL_REPLACEMENT);
    const unpatched = patched.replace(REAL_REPLACEMENT, REAL_ANCHOR);
    expect(unpatched).toContain(REAL_ANCHOR);
    expect(unpatched).not.toContain(PATCHED_CONDITION);
    // Ensure fixtures really are Mol* 5.14.0's full identify body, not a toy mock:
    expect(unpatched).toContain("this.webgl.resources.finalizePrograms(['pick'], true);");
    expect(unpatched).toContain('this.render(camera, frame);');
    expect(unpatched).toContain('this.buffers.read();');
    expect(unpatched).toContain('return this.getPickData(x, y, camera);');
    expect(unpatched).toContain('asyncIdentify(x, y, camera, frame) {');
    return { label: index === 0 ? 'ESM' : 'CJS', rel, patched, unpatched };
  });
}

function extractIdentifyFromSource(source: string): ExtractedIdentify {
  const match = source.match(/    identify\(x, y, camera, frame\) \{[\s\S]*?\n    \}/);
  expect(match).not.toBeNull();
  const methodSource = match![0].replace(/^    identify/, 'function');
  // ESM body references `isTimingMode`; CJS body references `debug_1.isTimingMode`. Inject both.
  const makeFn = new Function(
    'isTimingMode',
    'debug_1',
    'return (' + methodSource + ');',
  ) as (isTimingMode: boolean, debugModule: { isTimingMode: boolean }) => ExtractedIdentify;
  return makeFn(false, { isTimingMode: false });
}

function makeExtractedMock(state: { dirty: boolean; ready: boolean }) {
  const hit = { id: { objectId: 1, instanceId: 1, groupId: 1 }, position: [1, 2, 3] };
  const prepare = vi.fn();
  const finalizePrograms = vi.fn();
  const read = vi.fn(function (this: { ready: boolean }) {
    this.ready = true;
  });
  const render = vi.fn(function (this: { dirty: boolean }) {
    this.dirty = false;
  });
  const getPickData = vi.fn(function (this: { buffers: { ready: boolean } }) {
    // Mirrors PickBuffers.getId/getDepth (`if (!this.ready) return -1`) and getPickingId (`-1` -> undefined).
    return this.buffers.ready ? hit : undefined;
  });
  const mockThis: Record<string, unknown> = {
    dirty: state.dirty,
    prepare,
    webgl: {
      resources: { finalizePrograms },
      timer: { mark: vi.fn(), markEnd: vi.fn() },
    },
    buffers: { ready: state.ready, read },
    render,
    getPickData,
  };
  return { mockThis, hit, prepare, finalizePrograms, read, render };
}

function setupIsolatedPatchTree(unpatchedSources: string[]) {
  const tmp = mkdtempSync(join(tmpdir(), 'molstar-pick-transform-'));
  const scriptPath = join(tmp, 'scripts/patch-molstar-pick.mjs');
  mkdirSync(dirname(scriptPath), { recursive: true });
  copyFileSync(resolve(process.cwd(), 'scripts/patch-molstar-pick.mjs'), scriptPath);

  const molstarDir = join(tmp, 'node_modules/molstar');
  const writeVersion = (version: string) => {
    mkdirSync(molstarDir, { recursive: true });
    writeFileSync(join(molstarDir, 'package.json'), JSON.stringify({ version }), 'utf8');
  };
  const targetPaths = REAL_TARGET_RELS.map((rel) => {
    const p = join(tmp, rel);
    mkdirSync(dirname(p), { recursive: true });
    return p;
  });
  const writeTargets = (contents: string[]) => {
    targetPaths.forEach((p, i) => writeFileSync(p, contents[i], 'utf8'));
  };
  const readTargets = () => targetPaths.map((p) => readFileSync(p, 'utf8'));
  const writeViteSentinel = () => {
    const viteDir = join(tmp, 'node_modules/.vite');
    mkdirSync(join(viteDir, 'deps'), { recursive: true });
    const sentinel = join(viteDir, 'deps/sentinel.js');
    writeFileSync(sentinel, 'export const cached = "unpatched-molstar";\n', 'utf8');
    return sentinel;
  };
  const run = (...extra: string[]) =>
    execFileSync(process.execPath, [scriptPath, ...extra], { cwd: tmp, stdio: 'pipe' });
  const expectNonZeroFailure = (...extra: string[]) => {
    try {
      run(...extra);
    } catch (err) {
      const status = (err as { status?: number | null }).status;
      expect(typeof status === 'number' && status > 0).toBe(true);
      return;
    }
    throw new Error(`Expected patch-molstar-pick.mjs ${extra.join(' ')} to fail with non-zero exit`);
  };

  writeVersion('5.14.0');
  writeTargets(unpatchedSources);
  return { tmp, writeVersion, writeTargets, readTargets, writeViteSentinel, run, expectNonZeroFailure };
}

describe('patch-molstar-pick.mjs transformation output behavior and side-effect guards (AC2/AC3)', () => {
  it('transforms real molstar@5.14.0 ESM and CJS sources into byte-identical installed patched files and executes correct behavior', () => {
    const real = readRealUnpatchedAndPatched();
    const tree = setupIsolatedPatchTree(real.map((r) => r.unpatched));
    try {
      tree.run();
      tree.run('--verify');
      const transformed = tree.readTargets();
      // Script output must exactly reproduce the already-patched installed files (ESM and CJS).
      expect(transformed[0]).toBe(real[0].patched);
      expect(transformed[1]).toBe(real[1].patched);

      // Idempotent second application leaves files unchanged.
      tree.run();
      expect(tree.readTargets()).toEqual(transformed);

      const esmFn = extractIdentifyFromSource(transformed[0]);
      const cjsFn = extractIdentifyFromSource(transformed[1]);
      for (const [label, fn] of [['ESM', esmFn], ['CJS', cjsFn]] as const) {
        // Core regression: asyncIdentify left dirty=false, ready=false -> sync render + read restores ready and hits.
        const pending = makeExtractedMock({ dirty: false, ready: false });
        expect(fn.call(pending.mockThis, 10, 20, {}, 1), label).toBe(pending.hit);
        expect(pending.prepare).toHaveBeenCalledTimes(1);
        expect(pending.render).toHaveBeenCalledTimes(1);
        expect(pending.read).toHaveBeenCalledTimes(1);
        expect(pending.finalizePrograms).toHaveBeenCalledWith(['pick'], true);
        expect(pending.mockThis.buffers).toMatchObject({ ready: true });

        // Clean + ready -> zero extra render/read overhead, same as upstream.
        const clean = makeExtractedMock({ dirty: false, ready: true });
        expect(fn.call(clean.mockThis, 10, 20, {}, 1), label).toBe(clean.hit);
        expect(clean.prepare).toHaveBeenCalledTimes(1);
        expect(clean.render).not.toHaveBeenCalled();
        expect(clean.read).not.toHaveBeenCalled();
        expect(clean.finalizePrograms).not.toHaveBeenCalled();

        // dirty=true -> renders and reads for both ready states.
        for (const ready of [true, false]) {
          const dirty = makeExtractedMock({ dirty: true, ready });
          expect(fn.call(dirty.mockThis, 10, 20, {}, 1), label).toBe(dirty.hit);
          expect(dirty.render).toHaveBeenCalledTimes(1);
          expect(dirty.read).toHaveBeenCalledTimes(1);
          expect(dirty.finalizePrograms).toHaveBeenCalledWith(['pick'], true);
          expect(dirty.mockThis.buffers).toMatchObject({ ready: true });
        }
      }
    } finally {
      rmSync(tree.tmp, { recursive: true, force: true });
    }
  });

  it('unpatched real ESM and CJS identify bodies reproduce the false miss on (dirty=false, ready=false)', () => {
    for (const { label, unpatched } of readRealUnpatchedAndPatched()) {
      const fn = extractIdentifyFromSource(unpatched);
      const pending = makeExtractedMock({ dirty: false, ready: false });
      expect(fn.call(pending.mockThis, 10, 20, {}, 1), `${label} unpatched`).toBeUndefined();
      expect(pending.render).not.toHaveBeenCalled();
      expect(pending.read).not.toHaveBeenCalled();
      expect(pending.finalizePrograms).not.toHaveBeenCalled();
      expect(pending.mockThis.buffers).toMatchObject({ ready: false });

      // Sanity check: the same unpatched function still renders + reads when dirty=true.
      const dirty = makeExtractedMock({ dirty: true, ready: false });
      expect(fn.call(dirty.mockThis, 10, 20, {}, 1), `${label} unpatched dirty`).toBe(dirty.hit);
      expect(dirty.render).toHaveBeenCalledTimes(1);
      expect(dirty.read).toHaveBeenCalledTimes(1);
    }
  });

  it('clears node_modules/.vite only when patch writes and never writes/deletes cache in --verify mode', () => {
    const real = readRealUnpatchedAndPatched();
    const tree = setupIsolatedPatchTree(real.map((r) => r.unpatched));
    try {
      const sentinel1 = tree.writeViteSentinel();
      // 1. Fresh patch application writes files and clears .vite.
      tree.run();
      expect(existsSync(sentinel1)).toBe(false);
      expect(existsSync(join(tree.tmp, 'node_modules/.vite'))).toBe(false);
      tree.run('--verify');

      // 2. Idempotent non-verify run (changed=false) must NOT delete .vite again.
      const sentinel2 = tree.writeViteSentinel();
      tree.run();
      expect(existsSync(sentinel2)).toBe(true);

      // 3. Failing --verify on unpatched CJS must neither modify files nor delete .vite.
      const cjsPath = join(tree.tmp, real[1].rel);
      const esmBefore = tree.readTargets()[0];
      writeFileSync(cjsPath, real[1].unpatched, 'utf8');
      const cjsBefore = readFileSync(cjsPath, 'utf8');
      const esmMtime = statSync(join(tree.tmp, real[0].rel)).mtimeMs;
      const cjsMtime = statSync(cjsPath).mtimeMs;

      tree.expectNonZeroFailure('--verify');
      expect(tree.readTargets()[0]).toBe(esmBefore);
      expect(readFileSync(cjsPath, 'utf8')).toBe(cjsBefore);
      expect(statSync(join(tree.tmp, real[0].rel)).mtimeMs).toBe(esmMtime);
      expect(statSync(cjsPath).mtimeMs).toBe(cjsMtime);
      expect(existsSync(sentinel2)).toBe(true);

      // 4. Successful --verify is also strictly read-only (does not clear .vite).
      tree.run();
      expect(existsSync(sentinel2)).toBe(false);
      const sentinel3 = tree.writeViteSentinel();
      tree.run('--verify');
      expect(existsSync(sentinel3)).toBe(true);

      // Confirm real repository node_modules is untouched by isolated runs.
      expect(() =>
        execFileSync(process.execPath, ['scripts/patch-molstar-pick.mjs', '--verify'], {
          cwd: process.cwd(),
          stdio: 'pipe',
        }),
      ).not.toThrow();
    } finally {
      rmSync(tree.tmp, { recursive: true, force: true });
    }
  });

  it('rejects wrong version and unrecognized anchors non-zero without modifying targets', () => {
    const real = readRealUnpatchedAndPatched();
    const tree = setupIsolatedPatchTree(real.map((r) => r.unpatched));
    try {
      const sentinel = tree.writeViteSentinel();

      // Wrong version fails BEFORE any file write in both modes (content and mtime preserved).
      tree.writeVersion('5.15.0');
      const beforeMtimes = REAL_TARGET_RELS.map((rel) => statSync(join(tree.tmp, rel)).mtimeMs);
      tree.expectNonZeroFailure();
      tree.expectNonZeroFailure('--verify');
      expect(tree.readTargets()).toEqual(real.map((r) => r.unpatched));
      REAL_TARGET_RELS.forEach((rel, i) => {
        expect(statSync(join(tree.tmp, rel)).mtimeMs).toBe(beforeMtimes[i]);
      });
      expect(existsSync(sentinel)).toBe(true);

      // Unrecognized anchor (signature changed so anchor no longer matches) fails loudly.
      tree.writeVersion('5.14.0');
      const renamedEsm = real[0].unpatched.replace(
        '    identify(x, y, camera, frame) {',
        '    identifySync(x, y, camera, frame) {',
      );
      expect(renamedEsm).not.toContain(REAL_ANCHOR);
      tree.writeTargets([renamedEsm, real[1].unpatched]);
      tree.expectNonZeroFailure();
      expect(tree.readTargets()[0]).toBe(renamedEsm);
      expect(existsSync(sentinel)).toBe(true);

      // Unrecognized indentation in CJS also fails both patch and verify modes.
      const shiftedCjs = real[1].unpatched.replace(
        '        this.prepare();\n        if (this.dirty) {',
        '          this.prepare();\n          if (this.dirty) {',
      );
      expect(shiftedCjs).not.toContain(REAL_ANCHOR);
      tree.writeTargets([real[0].unpatched, shiftedCjs]);
      tree.expectNonZeroFailure();
      tree.expectNonZeroFailure('--verify');
      expect(tree.readTargets()[1]).toBe(shiftedCjs);
      expect(existsSync(sentinel)).toBe(true);
    } finally {
      rmSync(tree.tmp, { recursive: true, force: true });
    }
  });
});

describe('Mol* pick patch maintenance documentation guards (AC1/AC3/AC4)', () => {
  it('keeps docs/molstar-pick-patch.md and README links synchronized with the pinned version and CI step names', () => {
    const rootPkg = JSON.parse(readFileSync(resolve(process.cwd(), 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>;
    };
    const scriptText = readFileSync(resolve(process.cwd(), 'scripts/patch-molstar-pick.mjs'), 'utf8');
    const expectedVersionMatch = scriptText.match(/EXPECTED_MOLSTAR_VERSION = '([^']+)'/);
    expect(expectedVersionMatch).not.toBeNull();
    const expectedVersion = expectedVersionMatch![1];
    expect(rootPkg.dependencies.molstar).toBe(expectedVersion);

    const docPath = resolve(process.cwd(), 'docs/molstar-pick-patch.md');
    expect(existsSync(docPath)).toBe(true);
    const doc = readFileSync(docPath, 'utf8');
    for (const required of [
      expectedVersion,
      'this.dirty || !this.buffers.ready',
      'postinstall',
      'pretest',
      '--verify',
      'node_modules/molstar/lib/mol-canvas3d/helper/pick-helper.js',
      'node_modules/molstar/lib/commonjs/mol-canvas3d/helper/pick-helper.js',
      'Run browser suite (without TMol provider)',
      'Repeat shared navigation regression (no retries)',
      '--repeat-each=5 --retries=0',
      'b70f115ee4f0e69beda37bf189643a362d5cda9c',
      '## Upstream tracking',
      '2026-12-29',
      'https://github.com/molstar/molstar/issues/2120',
      'https://github.com/molstar/molstar/issues/1579',
      'PickHelper.identify() returns empty hits while asyncIdentify PBO read is still pending (buffers.ready === false)',
      'Upgrade Checklist',
      '退役条件',
      'plugin.canvas3d',
    ]) {
      expect(doc, `doc should contain ${required}`).toContain(required);
    }

    const readme = readFileSync(resolve(process.cwd(), 'README.md'), 'utf8');
    expect(readme).toContain('](docs/molstar-pick-patch.md)');
    // Verify relative docs links in README actually resolve to existing files.
    for (const match of readme.matchAll(/\]\((docs\/[^)#\s]+)(?:#[^)]*)?\)/g)) {
      expect(existsSync(resolve(process.cwd(), match[1])), `README link ${match[1]} exists`).toBe(true);
    }
  });
});
