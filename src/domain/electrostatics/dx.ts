import { computeElectrostaticCacheKey } from './cacheKey';
import { ElectrostaticGridError, type ElectrostaticGridV1, type Vec3 } from './types';
import { validateElectrostaticGrid } from './validate';

/**
 * OpenDX `.dx` parser matching services/electrostatics/dxgrid.py.
 *
 * Unit convention:
 * - Origin and deltas in APBS 3.5.0 `.dx` are in Angstrom by default; pass
 *   `lengthUnits: 'bohr'` when reading a Bohr `.dx` — origin/spacing are converted
 *   by BOHR_TO_ANGSTROM = 0.529177210903. Returned origin/spacing are ALWAYS Angstrom.
 * - Potential units: `attribute "units"` header is honoured if present; APBS 3.5.0
 *   omits it and writes `kT/e` thermal potential. Default and canonical value is `'kT/e'`.
 *   `'e/kT'` is treated as a label alias for thermal potential `kT/e` (values unchanged).
 * - Values are z-fastest: value(i,j,k) = values[(i*ny + j)*nz + k].
 */

export const BOHR_TO_ANGSTROM = 0.529177210903;
export const DEFAULT_DX_UNITS = 'kT/e';

export interface ParseDxGridOptions {
  /** 'angstrom' (APBS 3.5.0 default) or 'bohr'. Default 'angstrom'. */
  lengthUnits?: 'angstrom' | 'bohr';
  /** Explicit canonical unit label override (otherwise header, else 'kT/e'). */
  units?: string;
  /** Structure identity fingerprint (e.g. 'sha256:<pdb-sha256>'); defaults to 'unassigned'. */
  structureFingerprint?: string;
  prepParams?: Record<string, string | number | boolean>;
  solverName?: 'APBS';
  solverVersion?: string;
  solverParameters?: Record<string, unknown>;
  createdAt?: string;
  cacheKey?: string;
  provenance?: ElectrostaticGridV1['provenance'];
}

const COUNTS_RE = /^object\s+\S+\s+class\s+gridpositions\s+counts\s+(\d+)\s+(\d+)\s+(\d+)\b/i;
const ORIGIN_RE = /^origin\s+(\S+)\s+(\S+)\s+(\S+)\s*$/i;
const DELTA_RE = /^delta\s+(\S+)\s+(\S+)\s+(\S+)\s*$/i;
const ARRAY_RE = /^object\s+\S+\s+class\s+array\b(.*)$/i;
const FIELD_RE = /^field\s*=\s*data\b/i;
const UNITS_RE = /attribute\s+"units"\s+(?:string\s+)?"([^"]*)"/i;
const NUMERIC_TOKEN_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const KEYWORD_PREFIXES = ['attribute', 'object', 'component', 'field', 'end'];

function invalid(message: string): never {
  throw new ElectrostaticGridError('INVALID_GRID', message);
}

function parseFloatToken(tok: string): number {
  if (!NUMERIC_TOKEN_RE.test(tok)) {
    invalid(`invalid numeric token in OpenDX file: ${JSON.stringify(tok)}`);
  }
  const v = Number(tok);
  if (!Number.isFinite(v)) {
    invalid(`non-finite value in OpenDX grid: ${JSON.stringify(tok)}`);
  }
  return v;
}

function normalizeUnits(label: string | null): string {
  if (label === null || label === undefined) return DEFAULT_DX_UNITS;
  const low = label.trim().replace(/\s+/g, '').toLowerCase();
  if (low === 'kt/e' || low === 'kbt/e' || low === 'e/kt') return DEFAULT_DX_UNITS;
  return invalid(`unsupported OpenDX units header ${JSON.stringify(label)}; expected 'kT/e' or 'e/kT'`);
}

export function parseDxGrid(text: string, options: ParseDxGridOptions = {}): ElectrostaticGridV1 {
  const lengthUnits = options.lengthUnits ?? 'angstrom';
  if (lengthUnits !== 'angstrom' && lengthUnits !== 'bohr') {
    invalid(`lengthUnits must be 'angstrom' or 'bohr', got ${String(lengthUnits)}`);
  }
  if (typeof text !== 'string' || text.trim().length === 0) {
    invalid('OpenDX text is empty');
  }

  let dimensions: Vec3 | null = null;
  let originRaw: Vec3 | null = null;
  const deltas: Vec3[] = [];
  let headerUnits: string | null = null;
  let dataStartIdx: number | null = null;
  let expectedItems: number | null = null;

  const lines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.toLowerCase().startsWith('attribute') && line.toLowerCase().includes('attribute "units"')) {
      const m = UNITS_RE.exec(line);
      if (m) {
        headerUnits = m[1];
        break;
      }
    }
  }

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx].trim();
    if (!line || line.startsWith('#')) continue;
    const low = line.toLowerCase();
    const cm = COUNTS_RE.exec(line);
    if (cm) {
      const nx = Number(cm[1]), ny = Number(cm[2]), nz = Number(cm[3]);
      if (nx <= 0 || ny <= 0 || nz <= 0) invalid('OpenDX grid counts must be positive integers');
      dimensions = [nx, ny, nz];
    } else if (low.startsWith('origin')) {
      const m = ORIGIN_RE.exec(line);
      if (!m) invalid(`malformed OpenDX origin line: ${JSON.stringify(line)}`);
      originRaw = [parseFloatToken(m[1]), parseFloatToken(m[2]), parseFloatToken(m[3])];
    } else if (low.startsWith('delta')) {
      const m = DELTA_RE.exec(line);
      if (!m) invalid(`malformed OpenDX delta line: ${JSON.stringify(line)}`);
      if (deltas.length >= 3) invalid('OpenDX file has more than 3 delta lines');
      deltas.push([parseFloatToken(m[1]), parseFloatToken(m[2]), parseFloatToken(m[3])]);
    } else {
      const am = ARRAY_RE.exec(line);
      if (am) {
        const rest = am[1];
        if (!rest.toLowerCase().includes('data follows')) {
          invalid("OpenDX array header missing 'data follows'");
        }
        const itemsM = /\bitems\s+(\d+)\b/i.exec(rest);
        if (itemsM && dimensions !== null) {
          const candItems = Number(itemsM[1]);
          if (candItems !== dimensions[0] * dimensions[1] * dimensions[2]) {
            continue; // e.g. positions array
          }
        }
        if (itemsM) expectedItems = Number(itemsM[1]);
        const rankM = /\brank\s+(\d+)\b/i.exec(rest);
        if (rankM && Number(rankM[1]) !== 0 && Number(rankM[1]) !== 1) {
          invalid('OpenDX array rank must be 0 or 1');
        }
        const typeM = /\btype\s+(\S+)/i.exec(rest);
        if (typeM && !['double', 'float'].includes(typeM[1].toLowerCase())) {
          invalid(`unsupported OpenDX array type ${JSON.stringify(typeM[1])}`);
        }
        dataStartIdx = idx + 1;
        break;
      } else if (FIELD_RE.test(line)) {
        dataStartIdx = idx + 1;
        break;
      }
    }
  }

  if (!dimensions) invalid('OpenDX gridpositions counts header not found');
  if (!originRaw) invalid('OpenDX origin line not found');
  if (deltas.length !== 3) invalid('OpenDX requires exactly 3 delta vectors');
  if (dataStartIdx === null) invalid("OpenDX data array ('data follows' or 'field = data') not found");

  const [nx, ny, nz] = dimensions;
  const nExpected = nx * ny * nz;
  if (expectedItems !== null && expectedItems !== nExpected) {
    invalid(`OpenDX items (${expectedItems}) != nx*ny*nz (${nExpected})`);
  }

  const values: number[] = [];
  for (let idx = dataStartIdx; idx < lines.length; idx++) {
    const line = lines[idx].trim();
    if (!line || line.startsWith('#')) continue;
    const low = line.toLowerCase();
    if (KEYWORD_PREFIXES.some((p) => low.startsWith(p))) break;
    for (const tok of line.split(/\s+/)) {
      if (values.length >= nExpected) {
        invalid('OpenDX contains more scalar values than nx*ny*nz');
      }
      values.push(parseFloatToken(tok));
    }
  }
  if (values.length !== nExpected) {
    invalid(`OpenDX scalar count ${values.length} != nx*ny*nz ${nExpected}`);
  }

  const factor = lengthUnits === 'bohr' ? BOHR_TO_ANGSTROM : 1.0;
  const origin: Vec3 = [originRaw[0] * factor, originRaw[1] * factor, originRaw[2] * factor];
  const maxRawSpacing = Math.max(...deltas.flat().map((v) => Math.abs(v))) || 1.0;
  const tol = 1e-6 * maxRawSpacing;

  const diag: Vec3 = [deltas[0][0], deltas[1][1], deltas[2][2]];
  const offAxis = [
    deltas[0][1], deltas[0][2],
    deltas[1][0], deltas[1][2],
    deltas[2][0], deltas[2][1],
  ];
  if (offAxis.some((c) => Math.abs(c) > tol)) {
    invalid('non-axis-aligned (skewed/permuted) OpenDX delta vectors are not supported by diagonal spacing');
  }
  if (diag.some((s) => !Number.isFinite(s) || s <= 0)) {
    invalid(`OpenDX delta diagonal spacings must be positive: ${JSON.stringify(diag)}`);
  }
  const spacing: Vec3 = [diag[0] * factor, diag[1] * factor, diag[2] * factor];
  const deltaVectors = deltas.map((d) => d.map((v) => v * factor) as Vec3);
  const units = normalizeUnits(options.units !== undefined ? options.units : headerUnits);

  const structureFingerprint = options.structureFingerprint ?? 'unassigned';
  const prepParams = options.prepParams ?? {};
  const solverParameters = options.solverParameters ?? {};
  const solverVersion = options.solverVersion ?? 'unknown';
  const cacheKey = options.cacheKey ?? computeElectrostaticCacheKey({
    structureFingerprint,
    prepParams,
    solverName: options.solverName ?? 'APBS',
    solverVersion,
    solverParameters,
  });

  const grid: ElectrostaticGridV1 = {
    formatVersion: 1,
    origin,
    spacing,
    dimensions,
    units,
    values,
    structureFingerprint,
    prepParams,
    solver: {
      name: options.solverName ?? 'APBS',
      version: solverVersion,
      parameters: solverParameters,
    },
    createdAt: options.createdAt ?? new Date().toISOString(),
    cacheKey,
    provenance: {
      dxLengthUnits: lengthUnits,
      dxUnitsHeader: options.units !== undefined ? null : headerUnits,
      valuesOrder: 'z-fastest (idx = (i*ny + j)*nz + k)',
      bohrToAngstrom: BOHR_TO_ANGSTROM,
      ...options.provenance,
    },
  };
  // Store deltaVectors on provenance without widening the strict card interface.
  (grid.provenance as Record<string, unknown>).deltaVectors = deltaVectors;
  return validateElectrostaticGrid(grid, options.structureFingerprint);
}
