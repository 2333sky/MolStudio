/**
 * Minimal dependency-free ZIP reader/writer for portable MolStudio project packages.
 *
 * Writer uses method 0 (store) with fixed timestamps and UTF-8 names so archives
 * are byte-deterministic and uncompressed byte budgets can be verified exactly
 * before any payload is decoded. Reader supports method 0 and method 8 (deflate-raw),
 * validates local headers, central directory bounds and EOCD, enforces entry-count
 * and uncompressed-size budgets BEFORE inflating, and verifies CRC-32 for every entry.
 */

export type ZipErrorCode =
  | 'TRUNCATED_ARCHIVE'
  | 'INVALID_ZIP'
  | 'UNSUPPORTED_ZIP'
  | 'ARCHIVE_TOO_LARGE'
  | 'TOO_MANY_ENTRIES'
  | 'DUPLICATE_ENTRY'
  | 'UNSAFE_ENTRY_PATH'
  | 'ENTRY_CRC_MISMATCH'
  | 'ENTRY_SIZE_MISMATCH'
  | 'UNSUPPORTED_METHOD';

export class ZipPackageError extends Error {
  readonly code: ZipErrorCode;
  readonly entryPath?: string;

  constructor(code: ZipErrorCode, message: string, entryPath?: string) {
    super(message);
    this.name = 'ZipPackageError';
    this.code = code;
    if (entryPath !== undefined) this.entryPath = entryPath;
  }
}

export interface ZipWriteEntry {
  path: string;
  data: Uint8Array;
}

export interface ZipReadEntry {
  path: string;
  data: Uint8Array;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

export interface ZipReadLimits {
  maxArchiveBytes: number;
  maxEntries: number;
  maxTotalUncompressedBytes: number;
  maxEntryUncompressedBytes: number;
}

export const DEFAULT_ZIP_READ_LIMITS: ZipReadLimits = {
  maxArchiveBytes: 1024 * 1024 * 1024,
  maxEntries: 10_000,
  maxTotalUncompressedBytes: 512 * 1024 * 1024,
  maxEntryUncompressedBytes: 512 * 1024 * 1024,
};

const LOCAL_SIG = 0x04034b50;
const CENTRAL_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;
const ZIP_UTF8_FLAG = 0x0800;
const MAX_U32 = 0xffffffff;
const MAX_U16 = 0xffff;
/** 1980-01-01 00:00:00 in MS-DOS date/time encoding. */
const DOS_TIME = 0;
const DOS_DATE = 0x21;

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let bit = 0; bit < 8; bit++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function crc32Hex(value: number): string {
  return (value >>> 0).toString(16).padStart(8, '0');
}

export function isSafeZipEntryPath(path: unknown): path is string {
  return (
    typeof path === 'string' &&
    path.length > 0 &&
    !path.startsWith('/') &&
    !path.startsWith('\\') &&
    !path.includes('\\') &&
    !path.includes('\0') &&
    !path.endsWith('/') &&
    path.split('/').every((seg) => seg.length > 0 && seg !== '.' && seg !== '..')
  );
}

function assertSafePath(path: string): void {
  if (!isSafeZipEntryPath(path) || new TextEncoder().encode(path).length > MAX_U16) {
    throw new ZipPackageError('UNSAFE_ENTRY_PATH', `Unsafe or invalid ZIP entry path: ${String(path)}`, String(path));
  }
}

export function writeZipArchive(entries: readonly ZipWriteEntry[]): Uint8Array {
  if (entries.length > MAX_U16) {
    throw new ZipPackageError('TOO_MANY_ENTRIES', `ZIP entry count ${entries.length} exceeds classic ZIP limit.`);
  }
  const encoder = new TextEncoder();
  const seen = new Set<string>();
  const prepared = entries.map((entry) => {
    assertSafePath(entry.path);
    if (seen.has(entry.path)) {
      throw new ZipPackageError('DUPLICATE_ENTRY', `Duplicate ZIP entry path '${entry.path}'.`, entry.path);
    }
    seen.add(entry.path);
    const nameBytes = encoder.encode(entry.path);
    const crc = crc32(entry.data);
    return { ...entry, nameBytes, crc, offset: 0 };
  });

  let localTotal = 0;
  for (const item of prepared) {
    localTotal += 30 + item.nameBytes.length + item.data.byteLength;
    if (localTotal >= MAX_U32) {
      throw new ZipPackageError('ARCHIVE_TOO_LARGE', 'ZIP archive exceeds 4 GiB classic format limit.');
    }
  }
  let centralTotal = 0;
  for (const item of prepared) centralTotal += 46 + item.nameBytes.length;
  const totalLength = localTotal + centralTotal + 22;
  if (totalLength > MAX_U32) {
    throw new ZipPackageError('ARCHIVE_TOO_LARGE', 'ZIP archive exceeds 4 GiB classic format limit.');
  }

  const out = new Uint8Array(totalLength);
  const dv = new DataView(out.buffer);
  let offset = 0;

  for (const item of prepared) {
    item.offset = offset;
    dv.setUint32(offset, LOCAL_SIG, true);
    dv.setUint16(offset + 4, 20, true);
    dv.setUint16(offset + 6, ZIP_UTF8_FLAG, true);
    dv.setUint16(offset + 8, 0, true); // method 0: store
    dv.setUint16(offset + 10, DOS_TIME, true);
    dv.setUint16(offset + 12, DOS_DATE, true);
    dv.setUint32(offset + 14, item.crc, true);
    dv.setUint32(offset + 18, item.data.byteLength, true);
    dv.setUint32(offset + 22, item.data.byteLength, true);
    dv.setUint16(offset + 26, item.nameBytes.length, true);
    dv.setUint16(offset + 28, 0, true);
    out.set(item.nameBytes, offset + 30);
    out.set(item.data, offset + 30 + item.nameBytes.length);
    offset += 30 + item.nameBytes.length + item.data.byteLength;
  }

  const cdOffset = offset;
  for (const item of prepared) {
    dv.setUint32(offset, CENTRAL_SIG, true);
    dv.setUint16(offset + 4, 20, true);
    dv.setUint16(offset + 6, 20, true);
    dv.setUint16(offset + 8, ZIP_UTF8_FLAG, true);
    dv.setUint16(offset + 10, 0, true);
    dv.setUint16(offset + 12, DOS_TIME, true);
    dv.setUint16(offset + 14, DOS_DATE, true);
    dv.setUint32(offset + 16, item.crc, true);
    dv.setUint32(offset + 20, item.data.byteLength, true);
    dv.setUint32(offset + 24, item.data.byteLength, true);
    dv.setUint16(offset + 28, item.nameBytes.length, true);
    dv.setUint16(offset + 30, 0, true);
    dv.setUint16(offset + 32, 0, true);
    dv.setUint16(offset + 34, 0, true);
    dv.setUint16(offset + 36, 0, true);
    dv.setUint32(offset + 38, 0, true);
    dv.setUint32(offset + 42, item.offset, true);
    out.set(item.nameBytes, offset + 46);
    offset += 46 + item.nameBytes.length;
  }
  const cdSize = offset - cdOffset;

  dv.setUint32(offset, EOCD_SIG, true);
  dv.setUint16(offset + 4, 0, true);
  dv.setUint16(offset + 6, 0, true);
  dv.setUint16(offset + 8, prepared.length, true);
  dv.setUint16(offset + 10, prepared.length, true);
  dv.setUint32(offset + 12, cdSize, true);
  dv.setUint32(offset + 16, cdOffset, true);
  dv.setUint16(offset + 20, 0, true);
  return out;
}

function findEocd(bytes: Uint8Array): number {
  const minPos = Math.max(0, bytes.length - 22 - MAX_U16);
  for (let pos = bytes.length - 22; pos >= minPos; pos--) {
    if (new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(pos, true) !== EOCD_SIG) continue;
    const commentLen = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint16(pos + 20, true);
    if (pos + 22 + commentLen === bytes.length) return pos;
  }
  throw new ZipPackageError(
    'TRUNCATED_ARCHIVE',
    'ZIP end-of-central-directory record is missing or archive was truncated.',
    'end-of-central-directory',
  );
}

async function inflateRaw(data: Uint8Array, expectedSize: number, path: string): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new ZipPackageError('UNSUPPORTED_METHOD', `Cannot decompress entry '${path}': DecompressionStream unavailable.`, path);
  }
  try {
    const ds = new DecompressionStream('deflate-raw');
    const copy = new Uint8Array(data.byteLength);
    copy.set(data);
    const stream = new Blob([copy.buffer]).stream().pipeThrough(ds);
    const buf = await new Response(stream).arrayBuffer();
    if (buf.byteLength !== expectedSize) {
      throw new ZipPackageError(
        'ENTRY_SIZE_MISMATCH',
        `Entry '${path}' decompressed size ${buf.byteLength} does not match declared size ${expectedSize}.`,
        path,
      );
    }
    return new Uint8Array(buf);
  } catch (err) {
    if (err instanceof ZipPackageError) throw err;
    throw new ZipPackageError('INVALID_ZIP', `Entry '${path}' deflate stream is corrupt or truncated.`, path);
  }
}

export async function readZipArchive(
  bytes: Uint8Array,
  limits: Partial<ZipReadLimits> = {},
): Promise<ZipReadEntry[]> {
  const lim: ZipReadLimits = { ...DEFAULT_ZIP_READ_LIMITS, ...limits };
  if (bytes.byteLength > lim.maxArchiveBytes || bytes.byteLength > MAX_U32) {
    throw new ZipPackageError(
      'ARCHIVE_TOO_LARGE',
      `ZIP archive size ${bytes.byteLength} exceeds limit of ${lim.maxArchiveBytes} bytes.`,
      'archive',
    );
  }
  if (bytes.byteLength < 22) {
    throw new ZipPackageError(
      'TRUNCATED_ARCHIVE',
      'ZIP archive is shorter than its end-of-central-directory header (truncated archive).',
      'end-of-central-directory',
    );
  }

  const eocdPos = findEocd(bytes);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const diskNum = dv.getUint16(eocdPos + 4, true);
  const cdDisk = dv.getUint16(eocdPos + 6, true);
  const countOnDisk = dv.getUint16(eocdPos + 8, true);
  const count = dv.getUint16(eocdPos + 10, true);
  const cdSize = dv.getUint32(eocdPos + 12, true);
  const cdOffset = dv.getUint32(eocdPos + 16, true);

  if (diskNum !== 0 || cdDisk !== 0 || countOnDisk !== count) {
    throw new ZipPackageError('UNSUPPORTED_ZIP', 'Multi-disk ZIP archives are not supported.', 'end-of-central-directory');
  }
  if (count > lim.maxEntries) {
    throw new ZipPackageError(
      'TOO_MANY_ENTRIES',
      `ZIP entry count ${count} exceeds limit of ${lim.maxEntries}.`,
      'end-of-central-directory',
    );
  }
  if (count === MAX_U16 || cdOffset === MAX_U32 || cdSize === MAX_U32) {
    throw new ZipPackageError('UNSUPPORTED_ZIP', 'ZIP64 archives are not supported.', 'end-of-central-directory');
  }
  if (cdOffset > cdOffset + cdSize || cdOffset + cdSize > eocdPos || cdOffset + cdSize > bytes.byteLength) {
    throw new ZipPackageError(
      'TRUNCATED_ARCHIVE',
      'ZIP central directory offset/size is out of bounds (archive truncated or corrupt).',
      'central-directory',
    );
  }

  const decoder = new TextDecoder('utf-8', { fatal: true });
  const results: ZipReadEntry[] = [];
  const seen = new Set<string>();
  let cdPos = cdOffset;
  let totalUncompressed = 0;

  for (let i = 0; i < count; i++) {
    if (cdPos + 46 > cdOffset + cdSize || cdPos + 46 > bytes.byteLength) {
      throw new ZipPackageError('TRUNCATED_ARCHIVE', `ZIP central directory entry #${i} header is truncated.`, `entry#${i}`);
    }
    if (dv.getUint32(cdPos, true) !== CENTRAL_SIG) {
      throw new ZipPackageError('INVALID_ZIP', `Invalid central directory signature at entry #${i}.`, `entry#${i}`);
    }
    const flags = dv.getUint16(cdPos + 8, true);
    const method = dv.getUint16(cdPos + 10, true);
    const crc = dv.getUint32(cdPos + 16, true);
    const compressedSize = dv.getUint32(cdPos + 20, true);
    const uncompressedSize = dv.getUint32(cdPos + 24, true);
    const nameLen = dv.getUint16(cdPos + 28, true);
    const extraLen = dv.getUint16(cdPos + 30, true);
    const commentLen = dv.getUint16(cdPos + 32, true);
    const localOffset = dv.getUint32(cdPos + 42, true);
    const entryEnd = cdPos + 46 + nameLen + extraLen + commentLen;
    if (entryEnd > cdOffset + cdSize || entryEnd > bytes.byteLength) {
      throw new ZipPackageError('TRUNCATED_ARCHIVE', `ZIP central directory entry #${i} filename/extra is truncated.`, `entry#${i}`);
    }

    let path: string;
    try {
      path = decoder.decode(bytes.subarray(cdPos + 46, cdPos + 46 + nameLen));
    } catch {
      throw new ZipPackageError('INVALID_ZIP', `Entry #${i} has an invalid UTF-8 filename.`, `entry#${i}`);
    }
    if (!isSafeZipEntryPath(path)) {
      throw new ZipPackageError('UNSAFE_ENTRY_PATH', `Unsafe ZIP entry path '${path}'.`, path);
    }
    if (seen.has(path)) {
      throw new ZipPackageError('DUPLICATE_ENTRY', `Duplicate ZIP entry path '${path}'.`, path);
    }
    seen.add(path);

    if (flags & 0x0001) {
      throw new ZipPackageError('UNSUPPORTED_ZIP', `Encrypted ZIP entry '${path}' is not supported.`, path);
    }
    if (method !== 0 && method !== 8) {
      throw new ZipPackageError('UNSUPPORTED_METHOD', `Entry '${path}' uses unsupported compression method ${method}.`, path);
    }
    if (uncompressedSize > lim.maxEntryUncompressedBytes) {
      throw new ZipPackageError(
        'ARCHIVE_TOO_LARGE',
        `Entry '${path}' uncompressed size ${uncompressedSize} exceeds limit of ${lim.maxEntryUncompressedBytes} bytes.`,
        path,
      );
    }
    totalUncompressed += uncompressedSize;
    if (!Number.isSafeInteger(totalUncompressed) || totalUncompressed > lim.maxTotalUncompressedBytes) {
      throw new ZipPackageError(
        'ARCHIVE_TOO_LARGE',
        `Total uncompressed size exceeds limit of ${lim.maxTotalUncompressedBytes} bytes (at entry '${path}').`,
        path,
      );
    }

    if (localOffset + 30 > bytes.byteLength || localOffset + 30 > cdOffset) {
      throw new ZipPackageError('TRUNCATED_ARCHIVE', `Local header for entry '${path}' is out of bounds or truncated.`, path);
    }
    if (dv.getUint32(localOffset, true) !== LOCAL_SIG) {
      throw new ZipPackageError('INVALID_ZIP', `Invalid local file header signature for entry '${path}'.`, path);
    }
    const localMethod = dv.getUint16(localOffset + 8, true);
    if (localMethod !== method) {
      throw new ZipPackageError('INVALID_ZIP', `Local header method for '${path}' does not match central directory.`, path);
    }
    const localNameLen = dv.getUint16(localOffset + 26, true);
    const localExtraLen = dv.getUint16(localOffset + 28, true);
    if (localOffset + 30 + localNameLen > bytes.byteLength) {
      throw new ZipPackageError('TRUNCATED_ARCHIVE', `Local header filename for '${path}' is truncated.`, path);
    }
    for (let i = 0; i < nameLen; i++) {
      if (bytes[localOffset + 30 + i] !== bytes[cdPos + 46 + i]) {
        throw new ZipPackageError('INVALID_ZIP', `Local header filename differs from central directory for '${path}'.`, path);
      }
    }
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd < dataStart || dataEnd > bytes.byteLength || dataEnd > cdOffset) {
      throw new ZipPackageError(
        'TRUNCATED_ARCHIVE',
        `Data payload for entry '${path}' is truncated (expected ${compressedSize} compressed bytes).`,
        path,
      );
    }
    if (method === 0 && compressedSize !== uncompressedSize) {
      throw new ZipPackageError(
        'ENTRY_SIZE_MISMATCH',
        `Stored entry '${path}' has mismatched compressed (${compressedSize}) and uncompressed (${uncompressedSize}) sizes.`,
        path,
      );
    }

    const rawSlice = bytes.subarray(dataStart, dataEnd);
    const data =
      method === 0
        ? rawSlice.slice()
        : await inflateRaw(rawSlice, uncompressedSize, path);
    if (data.byteLength !== uncompressedSize) {
      throw new ZipPackageError(
        'ENTRY_SIZE_MISMATCH',
        `Entry '${path}' byte length ${data.byteLength} does not match declared size ${uncompressedSize}.`,
        path,
      );
    }
    const actualCrc = crc32(data);
    if (actualCrc !== crc) {
      throw new ZipPackageError(
        'ENTRY_CRC_MISMATCH',
        `CRC32 mismatch for entry '${path}' (expected ${crc32Hex(crc)}, got ${crc32Hex(actualCrc)}).`,
        path,
      );
    }

    results.push({ path, data, crc32: actualCrc, compressedSize, uncompressedSize, localHeaderOffset: localOffset });
    cdPos = entryEnd;
  }

  if (cdPos !== cdOffset + cdSize) {
    throw new ZipPackageError(
      'INVALID_ZIP',
      'Central directory size does not match its entries.',
      'central-directory',
    );
  }
  return results;
}
