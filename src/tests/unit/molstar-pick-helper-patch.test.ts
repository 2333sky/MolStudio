import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
