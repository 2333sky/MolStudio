export const PNG_USAGE = 'png filename [, width [, height [, dpi [, ray]]]]';

export const PNG_MAX_DIMENSION_PX = 16384;

export interface ParsedPngOptions {
  filename?: string;
  /** Target width in px; undefined means current viewport width (PyMOL width=0). */
  width?: number;
  /** Target height in px; undefined means current viewport height (PyMOL height=0). */
  height?: number;
  /** Dots-per-inch metadata to embed; undefined means unspecified (PyMOL dpi=0). */
  dpi?: number;
}

const PNG_KEYWORDS = [
  'filename',
  'width',
  'height',
  'dpi',
  'ray',
  'quiet',
  'prior',
  'format',
] as const;

type PngKeyword = (typeof PNG_KEYWORDS)[number];

const UNIT_PER_INCH: Record<string, number> = { in: 1, mm: 25.4, cm: 2.54 };
const NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

function stripQuotes(value: string): string {
  const text = value.trim();
  if (text.length >= 2 && ((text[0] === '"' && text.at(-1) === '"') || (text[0] === "'" && text.at(-1) === "'"))) {
    return text.slice(1, -1).trim();
  }
  return text;
}

function parseStrictNumber(raw: string, label: string): number {
  if (!NUMBER_RE.test(raw.trim())) {
    throw new Error(`png: ${label} must be a number (got '${raw.trim()}').`);
  }
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`png: ${label} must be finite (got '${raw}').`);
  return value;
}

function unitToPx(raw: string, label: 'width' | 'height', dpi: number): number | undefined {
  const text = stripQuotes(raw);
  if (!text) return undefined;
  const match = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)\s*([a-zA-Z]*)$/.exec(text);
  if (!match) {
    throw new Error(`png: invalid ${label} '${raw}' (expected pixels or a number with px, in, mm or cm suffix).`);
  }
  const value = Number(match[1]);
  const unit = match[2].toLowerCase();
  let px: number;
  if (!unit || unit === 'px') {
    px = Math.trunc(value);
  } else {
    const upi = UNIT_PER_INCH[unit];
    if (!upi) throw new Error(`png: unknown unit '${unit}', supported units are: in, mm, cm (or px).`);
    if (dpi < 1) {
      throw new Error(`png: dpi > 0 required with unit "${unit}" (pass dpi=..., e.g. png out.png, 10cm, dpi=300).`);
    }
    px = Math.trunc((value * dpi) / upi + 0.5);
  }
  if (!Number.isFinite(px) || px < 0) {
    throw new Error(`png: ${label} must be >= 0 (0 means current viewport ${label}, got '${raw}').`);
  }
  if (px === 0) return undefined;
  if (px > PNG_MAX_DIMENSION_PX) {
    throw new Error(`png: ${label} ${px}px exceeds the ${PNG_MAX_DIMENSION_PX}px maximum.`);
  }
  return px;
}

export function parsePngCommandArgs(args: string[]): ParsedPngOptions {
  if (args.length > PNG_KEYWORDS.length) {
    throw new Error(`Usage: ${PNG_USAGE}`);
  }
  const slots = new Map<PngKeyword, string>();
  const assign = (key: PngKeyword, raw: string) => {
    if (slots.has(key)) throw new Error(`png: multiple values for argument '${key}'.`);
    slots.set(key, raw);
  };
  for (let i = 0; i < args.length; i++) {
    const raw = args[i];
    const eq = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*([\s\S]*)$/.exec(raw.trim());
    if (eq && (PNG_KEYWORDS as readonly string[]).includes(eq[1])) {
      assign(eq[1] as PngKeyword, eq[2]);
      continue;
    }
    assign(PNG_KEYWORDS[i], raw);
  }

  const rawDpi = slots.get('dpi');
  let dpi = -1;
  if (rawDpi !== undefined && stripQuotes(rawDpi) !== '') {
    dpi = parseStrictNumber(stripQuotes(rawDpi), 'dpi');
  }
  // PyMOL image_dots_per_inch defaults to 0.0 (SettingInfo.h:529): dpi < 0 falls back to 0 (unspecified).
  const effectiveDpi = dpi < 0 ? 0 : dpi;

  const width = slots.has('width') ? unitToPx(slots.get('width')!, 'width', effectiveDpi) : undefined;
  const height = slots.has('height')
    ? unitToPx(slots.get('height')!, 'height', effectiveDpi)
    : undefined;

  const rawRay = slots.get('ray');
  let ray = 0;
  if (rawRay !== undefined && stripQuotes(rawRay) !== '') {
    const text = stripQuotes(rawRay).toLowerCase();
    if (/^[+-]?\d+$/.test(text)) ray = Number.parseInt(text, 10);
    else if (text === 'on' || text === 'true') ray = 1;
    else if (text === 'off' || text === 'false') ray = 0;
    else throw new Error(`png: ray must be 0 or 1 (got '${rawRay}').`);
  }
  if (ray !== 0) {
    throw new Error("png: ray tracing (ray=1) is not supported in MolStudio's WebGL renderer; pass ray=0.");
  }

  const rawPrior = slots.get('prior');
  if (rawPrior !== undefined && stripQuotes(rawPrior) !== '') {
    const text = stripQuotes(rawPrior);
    if (!/^[+-]?\d+$/.test(text) || ![-1, 0, 1].includes(Number(text))) {
      throw new Error(`png: prior must be -1, 0 or 1 (got '${rawPrior}').`);
    }
    if (Number(text) !== 0) {
      throw new Error(`png: prior image reuse (prior=${text}) is not supported in MolStudio; pass prior=0.`);
    }
  }

  const rawFormat = slots.get('format');
  if (rawFormat !== undefined && stripQuotes(rawFormat) !== '') {
    const text = stripQuotes(rawFormat).toLowerCase();
    if (text !== 'png' && text !== '0') {
      throw new Error(`png: only PNG output is supported (got format=${rawFormat}).`);
    }
  }

  const rawQuiet = slots.get('quiet');
  if (rawQuiet !== undefined && stripQuotes(rawQuiet) !== '') {
    const text = stripQuotes(rawQuiet);
    if (!/^[+-]?\d+$/.test(text)) throw new Error(`png: quiet must be an integer (got '${rawQuiet}').`);
  }

  const rawName = slots.get('filename') !== undefined ? stripQuotes(slots.get('filename')!) : '';
  const filename = rawName ? (rawName.endsWith('.png') ? rawName : `${rawName}.png`) : undefined;

  return {
    ...(filename ? { filename } : {}),
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
    ...(effectiveDpi > 0 ? { dpi: effectiveDpi } : {}),
  };
}

export function computePngPixelDimensions(
  baseWidth: number,
  baseHeight: number,
  width?: number,
  height?: number,
  scale?: number,
): { width: number; height: number } | null {
  const safeBaseW = baseWidth > 0 && Number.isFinite(baseWidth) ? baseWidth : 1;
  const safeBaseH = baseHeight > 0 && Number.isFinite(baseHeight) ? baseHeight : 1;
  const hasW = typeof width === 'number' && Number.isFinite(width) && width > 0;
  const hasH = typeof height === 'number' && Number.isFinite(height) && height > 0;
  if (hasW || hasH) {
    const rawW = hasW ? Math.round(width!) : Math.round((safeBaseW * height!) / safeBaseH);
    const rawH = hasH ? Math.round(height!) : Math.round((safeBaseH * width!) / safeBaseW);
    return {
      width: Math.min(PNG_MAX_DIMENSION_PX, Math.max(1, rawW)),
      height: Math.min(PNG_MAX_DIMENSION_PX, Math.max(1, rawH)),
    };
  }
  if (typeof scale === 'number' && Number.isFinite(scale) && scale > 0 && scale !== 1) {
    return {
      width: Math.min(PNG_MAX_DIMENSION_PX, Math.max(1, Math.round(safeBaseW * scale))),
      height: Math.min(PNG_MAX_DIMENSION_PX, Math.max(1, Math.round(safeBaseH * scale))),
    };
  }
  return null;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];

export function embedPngDpiChunk(bytes: Uint8Array, dpi: number): Uint8Array {
  if (!Number.isFinite(dpi) || dpi <= 0 || bytes.length < 45) return bytes;
  for (let i = 0; i < 8; i++) if (bytes[i] !== PNG_SIGNATURE[i]) return bytes;

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 8;
  let physStart = -1;
  let physEnd = -1;
  let insertAt = -1;
  while (offset + 12 <= bytes.length) {
    const length = view.getUint32(offset, false);
    const end = offset + 12 + length;
    if (end > bytes.length) return bytes;
    const type =
      String.fromCharCode(bytes[offset + 4]) +
      String.fromCharCode(bytes[offset + 5]) +
      String.fromCharCode(bytes[offset + 6]) +
      String.fromCharCode(bytes[offset + 7]);
    if (type === 'pHYs') {
      physStart = offset;
      physEnd = end;
    } else if (type === 'IDAT') {
      insertAt = offset;
      break;
    }
    offset = end;
  }
  if (insertAt < 0) return bytes;
  const replaceAt = physStart >= 0 ? physStart : insertAt;
  const replaceEnd = physEnd >= 0 ? physEnd : insertAt;

  const ppm = Math.max(1, Math.round(dpi / 0.0254));
  const chunk = new Uint8Array(21);
  const chunkView = new DataView(chunk.buffer);
  chunkView.setUint32(0, 9, false);
  chunk[4] = 112; // p
  chunk[5] = 72; // H
  chunk[6] = 89; // Y
  chunk[7] = 115; // s
  chunkView.setUint32(8, ppm, false);
  chunkView.setUint32(12, ppm, false);
  chunk[16] = 1;
  chunkView.setUint32(17, crc32(chunk.subarray(4, 17)), false);

  const removed = replaceEnd - replaceAt;
  const out = new Uint8Array(bytes.length - removed + chunk.length);
  out.set(bytes.subarray(0, replaceAt), 0);
  out.set(chunk, replaceAt);
  out.set(bytes.subarray(replaceEnd), replaceAt + chunk.length);
  return out;
}
