import { afterEach, describe, expect, it } from 'vitest';
import { MolstarAdapter } from '@/engine/molstarAdapter';
import type { AtomRecord } from '@/domain/atoms';
import type { ViewerProjection } from '@/engine/types';

// ---------------------------------------------------------------------------
// Minimal fakes: screenshot helper, Canvas3D props, and pickable records.
// ---------------------------------------------------------------------------

interface ScreenshotValues {
  resolution: { name: string; params: Record<string, number> };
  [key: string]: unknown;
}

class FakeScreenshotHelper {
  current: ScreenshotValues = {
    resolution: { name: 'viewport', params: {} },
    format: { name: 'png', params: {} },
  };
  applied: ScreenshotValues[] = [];
  drawSnapshots: { values: ScreenshotValues; background: any }[] = [];
  failNext = false;

  behaviors = {
    values: {
      value: this.current,
      next: (next: ScreenshotValues) => {
        this.current = next;
        this.behaviors.values.value = next;
        this.applied.push(next);
      },
    },
  };

  private onDraw: (values: ScreenshotValues) => any = () => undefined;

  setOnDraw(callback: (values: ScreenshotValues) => any): void {
    this.onDraw = callback;
  }

  getSizeAndViewport(): { width: number; height: number; viewport: unknown } {
    return { width: 720, height: 450, viewport: {} };
  }

  async getImageDataUri(): Promise<string> {
    this.drawSnapshots.push({ values: this.current, background: this.onDraw(this.current) });
    if (this.failNext) throw new Error('render failed');
    return 'data:image/png;base64,AAAA';
  }
}

function makeScreenshotPlugin() {
  const helper = new FakeScreenshotHelper();
  const backgroundCalls: any[] = [];
  const canvas3d = {
    props: {
      postprocessing: {
        background: {
          variant: {
            name: 'horizontalGradient',
            params: { topColor: 0xffffff, bottomColor: 0xffffff, ratio: 0.5, coverage: 'viewport' },
          },
        },
        outline: { name: 'off', params: {} },
        shadow: { name: 'off', params: {} },
      },
      renderer: { interiorDarkening: 0.5, ambientIntensity: 0.4 },
    },
    setProps(mutator: (draft: any) => void): void {
      mutator(canvas3d.props);
      backgroundCalls.push(canvas3d.props.postprocessing.background);
    },
  };
  helper.setOnDraw(() => canvas3d.props.postprocessing.background);
  const plugin = { helpers: { viewportScreenshot: helper }, canvas3d };
  return { plugin, helper, canvas3d, backgroundCalls };
}

interface DownloadStub {
  anchors: { download: string; href: string }[];
  restore(): void;
}

function stubDownload(): DownloadStub {
  const anchors: { download: string; href: string }[] = [];
  const g = globalThis as unknown as { document?: unknown };
  const original = g.document;
  g.document = {
    createElement: () => {
      const anchor = {
        download: '',
        href: '',
        style: {} as Record<string, string>,
        click() {},
        remove() {},
      };
      anchors.push(anchor);
      return anchor;
    },
    body: { appendChild() {} },
  };
  return {
    anchors,
    restore() {
      if (original === undefined) delete g.document;
      else g.document = original;
    },
  };
}

function atom(key: string, x: number, y: number, z: number): AtomRecord {
  return { key, chain: 'A', resi: '1', resn: 'ALA', name: 'CA', x, y, z } as unknown as AtomRecord;
}

function addRecord(adapter: MolstarAdapter, id: string, atoms: AtomRecord[]): void {
  (adapter as any).records.set(id, {
    objectId: id,
    name: id,
    format: 'pdb',
    rootRef: `ms/root/${id}`,
    createdRefs: [],
    structure: {} as any,
    atoms,
    rawAtoms: [],
    posByKey: new Map(atoms.map((a) => [a.key, { x: a.x, y: a.y, z: a.z }])),
    atomsByUnit: new Map(),
  });
}

function projectionFor(id: string, masks: Partial<Record<string, Set<string>>>): ViewerProjection {
  return {
    objects: [
      {
        objectId: id,
        visible: true,
        masks: {
          cartoon: masks.cartoon ?? new Set<string>(),
          sticks: masks.sticks ?? new Set<string>(),
          spheres: masks.spheres ?? new Set<string>(),
          surface: masks.surface ?? new Set<string>(),
          lines: masks.lines ?? new Set<string>(),
        },
        colors: new Map(),
        labels: new Map(),
      },
    ],
    overlays: [],
    measurements: [],
    background: '#ffffff',
    lighting: 'classic',
    clipping: { enabled: false, mode: 'slab', near: 5, far: 15 },
    cameraMode: 'perspective',
    stickRadius: 0.2,
  };
}

describe('MolstarAdapter picking visibility', () => {
  let download: DownloadStub | null = null;

  afterEach(() => {
    download?.restore();
    download = null;
  });

  function pickAdapter(): MolstarAdapter {
    const adapter = new MolstarAdapter();
    (adapter as any).plugin = {};
    (adapter as any).projectPoint = () => ({ x: 10, y: 10, depth: 0 });
    addRecord(adapter, 'obj', [
      atom('A:1:ALA:CA', 0, 0, 0),
      atom('A:1:ALA:CB', 1, 0, 0),
    ]);
    (adapter as any).objectVisible.set('obj', true);
    (adapter as any).latestProjection = projectionFor('obj', {});
    return adapter;
  }

  it('does not pick or snap atoms when every representation mask is empty', () => {
    const adapter = pickAdapter();
    expect(adapter.pickAtomAt(10, 10)).toBeUndefined();
    expect(adapter.findAtom({ cssX: 10, cssY: 10 })).toBeUndefined();
  });

  it('keeps atoms pickable while no projection has been received yet', () => {
    const adapter = pickAdapter();
    (adapter as any).latestProjection = null;
    expect(adapter.pickAtomAt(10, 10)?.key).toBe('A:1:ALA:CA');
    expect(adapter.findAtom({ cssX: 10, cssY: 10 })?.atom.key).toBe('A:1:ALA:CA');
  });

  it('restricts picking to keys present in non-empty masks', () => {
    const adapter = pickAdapter();
    (adapter as any).latestProjection = projectionFor('obj', {
      sticks: new Set(['A:1:ALA:CB']),
    });
    expect(adapter.pickAtomAt(10, 10)?.key).toBe('A:1:ALA:CB');
    expect(adapter.findAtom({ cssX: 10, cssY: 10 })?.atom.key).toBe('A:1:ALA:CB');
  });

  it('ignores duplicate-suffix keys and hidden objects', () => {
    const adapter = pickAdapter();
    (adapter as any).latestProjection = projectionFor('obj', {
      lines: new Set(['A:1:ALA:CB#2']),
    });
    expect(adapter.pickAtomAt(10, 10)?.key).toBe('A:1:ALA:CB');
    const hidden = pickAdapter();
    (hidden as any).objectVisible.set('obj', false);
    expect(hidden.pickAtomAt(10, 10)).toBeUndefined();
  });
});

describe('MolstarAdapter capturePng options', () => {
  let download: DownloadStub | null = null;

  afterEach(() => {
    download?.restore();
    download = null;
  });

  function captureAdapter() {
    const { plugin, helper, canvas3d, backgroundCalls } = makeScreenshotPlugin();
    const adapter = new MolstarAdapter();
    (adapter as any).plugin = plugin;
    (adapter as any).background = '#ffffff';
    (adapter as any).lighting = 'classic';
    return { adapter, plugin, helper, canvas3d, backgroundCalls };
  }

  it('uses scale and background during the draw, then restores both', async () => {
    download = stubDownload();
    const { adapter, helper, canvas3d, backgroundCalls } = captureAdapter();
    const initialValues = helper.current;
    const initialBackground = JSON.parse(JSON.stringify(canvas3d.props.postprocessing.background));

    await adapter.capturePng({ scale: 2, background: '#e2e8f0', filename: 'scaled.png' });

    expect(helper.applied).toHaveLength(2);
    expect(helper.applied[0]).toMatchObject({
      resolution: { name: 'custom', params: { width: 1440, height: 900 } },
    });
    expect(helper.applied[1]).toBe(initialValues);
    expect(helper.drawSnapshots).toHaveLength(1);
    const draw = helper.drawSnapshots[0]!;
    expect(draw.values.resolution).toEqual({ name: 'custom', params: { width: 1440, height: 900 } });
    expect(draw.background.variant.params).toMatchObject({
      topColor: 0xe2e8f0,
      bottomColor: 0xe2e8f0,
    });

    // Restored after the capture finished.
    expect(helper.current).toBe(initialValues);
    expect(helper.current.resolution).toEqual({ name: 'viewport', params: {} });
    expect(canvas3d.props.postprocessing.background).toEqual(initialBackground);
    expect(backgroundCalls.at(-1)?.variant.params).toMatchObject({
      topColor: 0xffffff,
      bottomColor: 0xffffff,
    });
    expect(download.anchors).toHaveLength(1);
    expect(download.anchors[0]).toMatchObject({
      href: 'data:image/png;base64,AAAA',
      download: 'scaled.png',
    });
  });

  it('leaves settings untouched for the default viewport capture', async () => {
    download = stubDownload();
    const { adapter, helper, backgroundCalls } = captureAdapter();
    const initialValues = helper.current;
    const callsBefore = backgroundCalls.length;

    await adapter.capturePng({ filename: 'plain.png' });

    expect(helper.applied).toHaveLength(0);
    expect(helper.current).toBe(initialValues);
    expect(backgroundCalls).toHaveLength(callsBefore);
    expect(download.anchors[0]?.download).toBe('plain.png');
  });

  it('defaults the filename and supports background-only capture', async () => {
    download = stubDownload();
    const { adapter, helper, backgroundCalls } = captureAdapter();

    await adapter.capturePng({ background: 'white' });

    expect(helper.applied).toHaveLength(0);
    expect(helper.drawSnapshots[0]?.background.variant.params).toMatchObject({
      topColor: 0xffffff,
      bottomColor: 0xffffff,
    });
    expect(backgroundCalls.at(-1)?.variant.params).toMatchObject({
      topColor: 0xffffff,
      bottomColor: 0xffffff,
    });
    expect(download.anchors[0]?.download).toBe('molstudio.png');
  });

  it('maps legacy dark capture background options to white', async () => {
    download = stubDownload();
    const { adapter, helper } = captureAdapter();

    await adapter.capturePng({ background: 'dark' });

    expect(helper.drawSnapshots[0]?.background.variant.params).toMatchObject({
      topColor: 0xffffff,
      bottomColor: 0xffffff,
    });
    expect(download.anchors).toHaveLength(1);
  });

  it('normalizes legacy dark projection backgrounds and keeps custom hex', () => {
    const { adapter } = captureAdapter();
    (adapter as any).background = 'dark';
    expect((adapter as any).backgroundHex()).toBe('#ffffff');
    (adapter as any).background = 'white';
    expect((adapter as any).backgroundHex()).toBe('#ffffff');
    (adapter as any).background = '#abc';
    expect((adapter as any).backgroundHex()).toBe('#aabbcc');
    (adapter as any).background = '#E2E8F0';
    expect((adapter as any).backgroundHex()).toBe('#e2e8f0');
  });

  it('restores scale and background when drawing fails', async () => {
    download = stubDownload();
    const { adapter, helper, canvas3d } = captureAdapter();
    const initialValues = helper.current;
    const initialBackground = JSON.parse(JSON.stringify(canvas3d.props.postprocessing.background));
    helper.failNext = true;

    await expect(adapter.capturePng({ scale: 4, background: '#112233' })).rejects.toThrow('render failed');

    expect(helper.current).toBe(initialValues);
    expect(canvas3d.props.postprocessing.background).toEqual(initialBackground);
    expect(download.anchors).toHaveLength(0);
  });

  it('keeps working when scale is 1 or non-finite', async () => {
    download = stubDownload();
    const { adapter, helper } = captureAdapter();

    await adapter.capturePng({ scale: 1 });
    await adapter.capturePng({ scale: Number.NaN });

    expect(helper.applied).toHaveLength(0);
    expect(download.anchors).toHaveLength(2);
  });
});
