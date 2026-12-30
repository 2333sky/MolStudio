import { afterEach, describe, expect, it } from 'vitest';
import {
  PNG_MAX_DIMENSION_PX,
  PNG_USAGE,
  computePngPixelDimensions,
  embedPngDpiChunk,
  parsePngCommandArgs,
} from '@/domain/pngOptions';
import { pngHandler } from '@/commands/handlers/system';
import { COMMAND_REGISTRY } from '@/commands/registry';
import type { CommandContext } from '@/commands/context';
import { MolstarAdapter } from '@/engine/molstarAdapter';

// ---------------------------------------------------------------------------
// Minimal PNG byte builder and PNG chunk reader for pHYs assertions.
// ---------------------------------------------------------------------------

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i]!;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makeChunk(type: string, data: number[]): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  for (let i = 0; i < data.length; i++) out[8 + i] = data[i]!;
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

function makeMinimalPng(withPphys = false): Uint8Array {
  const ihdr = makeChunk('IHDR', [0, 0, 0, 2, 0, 0, 0, 2, 8, 2, 0, 0, 0]);
  const phys = makeChunk('pHYs', [0, 0, 0, 1, 0, 0, 0, 1, 1]);
  const idat = makeChunk('IDAT', [1, 2, 3, 4]);
  const iend = makeChunk('IEND', []);
  const parts = withPphys
    ? [new Uint8Array(PNG_SIGNATURE), ihdr, phys, idat, iend]
    : [new Uint8Array(PNG_SIGNATURE), ihdr, idat, iend];
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

interface ParsedChunk {
  type: string;
  data: Uint8Array;
  crcValid: boolean;
}

function parsePngChunks(bytes: Uint8Array): ParsedChunk[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out: ParsedChunk[] = [];
  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const len = view.getUint32(offset);
    const type = String.fromCharCode(
      bytes[offset + 4]!,
      bytes[offset + 5]!,
      bytes[offset + 6]!,
      bytes[offset + 7]!,
    );
    const data = bytes.subarray(offset + 8, offset + 8 + len);
    const storedCrc = view.getUint32(offset + 8 + len);
    out.push({ type, data, crcValid: crc32(bytes.subarray(offset + 4, offset + 8 + len)) === storedCrc });
    offset += 12 + len;
  }
  expect(offset).toBe(bytes.length);
  return out;
}

function pphysPayload(dpi: number): number[] {
  const ppm = Math.max(1, Math.round(dpi / 0.0254));
  return [
    (ppm >>> 24) & 0xff,
    (ppm >>> 16) & 0xff,
    (ppm >>> 8) & 0xff,
    ppm & 0xff,
    (ppm >>> 24) & 0xff,
    (ppm >>> 16) & 0xff,
    (ppm >>> 8) & 0xff,
    ppm & 0xff,
    1,
  ];
}

// ---------------------------------------------------------------------------
// Screenshot fakes (mirrors adapter-picking-capture.test.ts).
// ---------------------------------------------------------------------------

class FakeScreenshotHelper {
  current: Record<string, any> = {
    resolution: { name: 'viewport', params: {} },
    format: { name: 'png', params: {} },
  };
  applied: Record<string, any>[] = [];
  drawSnapshots: Record<string, any>[] = [];
  failNext = false;
  nextUri = 'data:image/png;base64,AAAA';

  behaviors = {
    values: {
      value: this.current,
      next: (next: Record<string, any>) => {
        this.current = next;
        this.behaviors.values.value = next;
        this.applied.push(next);
      },
    },
  };

  setOnDraw(_callback: (values: Record<string, any>) => any): void {}

  getSizeAndViewport() {
    return { width: 720, height: 450, viewport: {} };
  }

  async getImageDataUri(): Promise<string> {
    this.drawSnapshots.push({ ...this.current });
    if (this.failNext) throw new Error('render failed');
    return this.nextUri;
  }
}

function makeCaptureAdapter() {
  const helper = new FakeScreenshotHelper();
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
    setProps(mutator: (draft: any) => void) {
      mutator(canvas3d.props);
    },
  };
  const plugin = { helpers: { viewportScreenshot: helper }, canvas3d };
  const adapter = new MolstarAdapter();
  (adapter as any).plugin = plugin;
  (adapter as any).background = '#ffffff';
  (adapter as any).lighting = 'classic';
  return { adapter, helper };
}

function stubDownload() {
  const anchors: { download: string; href: string }[] = [];
  const g = globalThis as unknown as { document?: unknown };
  const original = g.document;
  g.document = {
    createElement: () => {
      const anchor = { download: '', href: '', style: {} as Record<string, string>, click() {}, remove() {} };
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

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('PyMOL png argument parsing (exporting.py:478-605)', () => {
  it('exposes the exact PyMOL usage string and registry usage sync', () => {
    expect(PNG_USAGE).toBe('png filename [, width [, height [, dpi [, ray]]]]');
    expect(COMMAND_REGISTRY.get('png')?.usage).toBe(PNG_USAGE);
    expect(COMMAND_REGISTRY.get('png')?.compatibility).toBe('approximate');
  });

  it('parses positional filename/width/height/dpi/ray with case-sensitive .png suffix', () => {
    expect(parsePngCommandArgs([])).toEqual({});
    expect(parsePngCommandArgs(['fig1', '1200', '900', '300', '0'])).toEqual({
      filename: 'fig1.png',
      width: 1200,
      height: 900,
      dpi: 300,
    });
    // exporting.py:569 `not filename.endswith(".png")` is case-sensitive.
    expect(parsePngCommandArgs(['fig1.PNG'])?.filename).toBe('fig1.PNG.png');
    expect(parsePngCommandArgs(['fig1.png'])?.filename).toBe('fig1.png');
    expect(parsePngCommandArgs(['"my figure.png"'])?.filename).toBe('my figure.png');
    expect(parsePngCommandArgs(["'quoted name'"])?.filename).toBe('quoted name.png');
  });

  it('supports keyword arguments and rejects duplicate keyword assignments and extra args', () => {
    expect(parsePngCommandArgs(['width=640', 'filename="plot.png"', 'dpi=144'])).toEqual({
      filename: 'plot.png',
      width: 640,
      dpi: 144,
    });
    expect(() => parsePngCommandArgs(['width=100', 'width=200'])).toThrow(/multiple values for argument 'width'/);
    expect(() => parsePngCommandArgs(['a', '1', '2', '3', '0', '0', '0', '0', 'extra'])).toThrow(/Usage:/);
  });

  it('converts in/mm/cm with dpi rounding (value*dpi/upi + 0.5) and truncates bare px', () => {
    expect(parsePngCommandArgs(['out', '10in', '2in', '300'])).toMatchObject({ width: 3000, height: 600 });
    expect(parsePngCommandArgs(['out', '2.54cm', '25.4mm', '100'])).toMatchObject({ width: 100, height: 100 });
    // 10cm at 300 dpi = 1181.102... px → int(...) truncates to 1181.
    expect(parsePngCommandArgs(['out', '10cm', '', '300'])).toMatchObject({ width: 1181 });
    expect(parsePngCommandArgs(['out', '640.9px', '480.7'])).toMatchObject({ width: 640, height: 480 });
  });

  it('requires dpi >= 1 for physical units and rejects unknown units', () => {
    expect(() => parsePngCommandArgs(['out', '10cm'])).toThrow(/dpi > 0 required/);
    expect(() => parsePngCommandArgs(['out', '10mm', '', '0'])).toThrow(/dpi > 0 required/);
    expect(() => parsePngCommandArgs(['out', '12pt', '100', '300'])).toThrow(/unknown unit 'pt'/);
  });

  it('treats 0 dimensions and dpi <= 0 as unspecified and enforces the 16384 px cap', () => {
    expect(parsePngCommandArgs(['out', '0', '0', '0'])).toEqual({ filename: 'out.png' });
    expect(parsePngCommandArgs(['out', '100', '', '-5'])).toEqual({ filename: 'out.png', width: 100 });
    expect(parsePngCommandArgs(['out', String(PNG_MAX_DIMENSION_PX), '1'])).toMatchObject({
      width: PNG_MAX_DIMENSION_PX,
    });
    expect(() => parsePngCommandArgs(['out', '16385', '10'])).toThrow(/16384/);
    expect(() => parsePngCommandArgs(['out', '-1', '10'])).toThrow(/must be >= 0/);
    expect(() => parsePngCommandArgs(['out', 'abc', '10'])).toThrow(/invalid width/);
    expect(() => parsePngCommandArgs(['out', '100', '100', 'abc'])).toThrow(/dpi must be a number/);
  });

  it('fails loudly instead of silently ignoring ray, prior or non-PNG format requests', () => {
    expect(() => parsePngCommandArgs(['out', '100', '100', '0', '1'])).toThrow(/ray tracing/);
    expect(() => parsePngCommandArgs(['out', '', '', '', 'on'])).toThrow(/ray tracing/);
    expect(parsePngCommandArgs(['out', '', '', '', 'off'])).toEqual({ filename: 'out.png' });
    expect(() => parsePngCommandArgs(['ray=maybe'])).toThrow(/ray must be 0 or 1/);
    expect(() => parsePngCommandArgs(['prior=1'])).toThrow(/prior image reuse/);
    expect(() => parsePngCommandArgs(['prior=2'])).toThrow(/prior must be -1, 0 or 1/);
    expect(parsePngCommandArgs(['prior=0'])).toEqual({});
    expect(() => parsePngCommandArgs(['format=jpeg'])).toThrow(/only PNG output/);
    expect(parsePngCommandArgs(['format=png'])).toEqual({});
    expect(parsePngCommandArgs(['format=0'])).toEqual({});
    expect(() => parsePngCommandArgs(['quiet=abc'])).toThrow(/quiet must be an integer/);
  });
});

describe('computePngPixelDimensions', () => {
  it('keeps aspect ratio when only one dimension is given (PyMOL width/height semantics)', () => {
    expect(computePngPixelDimensions(720, 450, 360, undefined, undefined)).toEqual({
      width: 360,
      height: 225,
    });
    expect(computePngPixelDimensions(720, 450, undefined, 900, undefined)).toEqual({
      width: 1440,
      height: 900,
    });
    expect(computePngPixelDimensions(720, 450, 1200, 800, 2)).toEqual({ width: 1200, height: 800 });
  });

  it('falls back to scale and clamps to [1, 16384]', () => {
    expect(computePngPixelDimensions(720, 450, undefined, undefined, 2)).toEqual({
      width: 1440,
      height: 900,
    });
    expect(computePngPixelDimensions(720, 450, undefined, undefined, 1)).toBeNull();
    expect(computePngPixelDimensions(720, 450, undefined, undefined, undefined)).toBeNull();
    expect(computePngPixelDimensions(1000, 1000, 99999, undefined)).toEqual({
      width: 16384,
      height: 16384,
    });
    expect(computePngPixelDimensions(1000, 1000, undefined, 0.01)).toEqual({ width: 1, height: 1 });
  });
});

describe('embedPngDpiChunk (PNG pHYs)', () => {
  it('inserts a valid pHYs chunk right before IDAT with rounded pixels-per-metre and CRC32', () => {
    const png = makeMinimalPng(false);
    const out = embedPngDpiChunk(png, 300);
    expect(out).not.toBe(png);
    expect(Array.from(out.subarray(0, 8))).toEqual(PNG_SIGNATURE);
    const chunks = parsePngChunks(out);
    expect(chunks.map((c) => c.type)).toEqual(['IHDR', 'pHYs', 'IDAT', 'IEND']);
    const phys = chunks[1]!;
    expect(phys.data.length).toBe(9);
    expect(Array.from(phys.data)).toEqual(pphysPayload(300));
    expect(phys.crcValid).toBe(true);
  });

  it('replaces an existing pHYs chunk without duplicating it', () => {
    const png = makeMinimalPng(true);
    const out = embedPngDpiChunk(png, 600);
    expect(out.length).toBe(png.length);
    const chunks = parsePngChunks(out);
    expect(chunks.map((c) => c.type)).toEqual(['IHDR', 'pHYs', 'IDAT', 'IEND']);
    expect(Array.from(chunks[1]!.data)).toEqual(pphysPayload(600));
    expect(chunks[1]!.crcValid).toBe(true);
  });

  it('returns the original reference for non-positive dpi or invalid PNG bytes', () => {
    const png = makeMinimalPng(false);
    expect(embedPngDpiChunk(png, 0)).toBe(png);
    expect(embedPngDpiChunk(png, -10)).toBe(png);
    expect(embedPngDpiChunk(png, Number.NaN)).toBe(png);
    const notPng = new Uint8Array(64);
    expect(embedPngDpiChunk(notPng, 300)).toBe(notPng);
    const shortPng = new Uint8Array(PNG_SIGNATURE);
    expect(embedPngDpiChunk(shortPng, 300)).toBe(shortPng);
  });
});

describe('MolstarAdapter capturePng dimension and dpi handling', () => {
  let download: ReturnType<typeof stubDownload> | null = null;

  afterEach(() => {
    download?.restore();
    download = null;
  });

  it('sets custom resolution for explicit width/height, preserves aspect on one side, and restores in finally', async () => {
    download = stubDownload();
    const { adapter, helper } = makeCaptureAdapter();
    const initialValues = helper.current;

    await adapter.capturePng({ filename: 'sized.png', width: 1440, height: 900 });
    expect(helper.drawSnapshots[0]?.resolution).toEqual({
      name: 'custom',
      params: { width: 1440, height: 900 },
    });
    expect(helper.current).toBe(initialValues);

    helper.drawSnapshots = [];
    await adapter.capturePng({ filename: 'half.png', width: 360 });
    expect(helper.drawSnapshots[0]?.resolution).toEqual({
      name: 'custom',
      params: { width: 360, height: 225 },
    });
    expect(helper.current).toBe(initialValues);

    helper.failNext = true;
    await expect(adapter.capturePng({ width: 400, height: 200 })).rejects.toThrow('render failed');
    expect(helper.current).toBe(initialValues);
  });

  it('embeds pHYs metadata into downloaded real PNG bytes and leaves invalid data URIs untouched', async () => {
    download = stubDownload();
    const { adapter, helper } = makeCaptureAdapter();
    const png = makeMinimalPng(false);
    helper.nextUri = `data:image/png;base64,${Buffer.from(png).toString('base64')}`;
    const initialValues = helper.current;

    await adapter.capturePng({ dpi: 300 });
    // dpi alone must not force a custom resolution pass.
    expect(helper.applied).toHaveLength(0);
    expect(helper.current).toBe(initialValues);
    expect(download.anchors).toHaveLength(1);
    expect(download.anchors[0]!.download).toBe('molstudio.png');
    const href = download.anchors[0]!.href;
    expect(href.startsWith('data:image/png;base64,')).toBe(true);
    const decoded = Uint8Array.from(Buffer.from(href.slice('data:image/png;base64,'.length), 'base64'));
    const chunks = parsePngChunks(decoded);
    expect(chunks.map((c) => c.type)).toEqual(['IHDR', 'pHYs', 'IDAT', 'IEND']);
    expect(Array.from(chunks[1]!.data)).toEqual(pphysPayload(300));

    helper.nextUri = 'data:image/png;base64,AAAA';
    await adapter.capturePng({ dpi: 300, filename: 'fake.png' });
    expect(download.anchors[1]).toMatchObject({
      download: 'fake.png',
      href: 'data:image/png;base64,AAAA',
    });
  });
});

describe('pngHandler command bridge', () => {
  it('passes parsed options to ctx.capturePng and reports capture details', async () => {
    const calls: any[] = [];
    const ctx = {
      capturePng: async (opts: any) => {
        calls.push(opts);
      },
    } as unknown as CommandContext;

    const full = await pngHandler(ctx, ['fig', '640', '480', '300'], 'fig, 640, 480, 300');
    expect(full?.status).toBe('ok');
    expect(full?.message.startsWith('Captured PNG')).toBe(true);
    expect(calls[0]).toEqual({ filename: 'fig.png', width: 640, height: 480, dpi: 300 });

    const bare = await pngHandler(ctx, [], '');
    expect(bare?.status).toBe('ok');
    expect(calls[1]).toEqual({});
  });
});
