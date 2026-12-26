import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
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
