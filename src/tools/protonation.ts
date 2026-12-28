/**
 * Residue protonation / tautomer microstate assignment layer for `h_add` (#27, #24).
 *
 * Architecture (strictly separated from 3D hydrogen coordinate placement in
 * `src/tools/hydrogens.ts`):
 *   1. Coordination perception (`perceiveCoordination`): collects N/O/S (and
 *      typed-edge non-metal heavy) metal donor contacts from explicit
 *      `kind: 'metal-coordination'` bonds plus geometric donor evidence in
 *      [1.5, 3.0] Å. Metal contacts are coordination constraints, NOT covalent
 *      bonds. Covalent geometry/valence calculations never see metal donors.
 *   2. Microstate assignment (`assignProtonationStates`): pure, deterministic
 *      decision of per-residue `stateId`, per-atom target total H counts
 *      (`perAtomTargets`), formal charge expectations (`formalCharge` net and
 *      `perAtomFormalCharges`), provenance (`source`), `assumptions` and
 *      `warnings`. Precedence (highest first):
 *      `user-override` > `external-provider` > `coordination-heuristic`
 *      (`coordinationPolicy: 'auto'`, default) > `default-template`.
 *   3. 3D placement: `computeHydrogens` consumes `ProtonationDecision` targets
 *      and places H with fixed bond lengths / `hydrogenDirections` geometry. It
 *      never re-decides tautomers on its own.
 *
 * Scientific scope: the default pH-7 templates and the metal-coordination
 * heuristic are chemical heuristics, NOT a pKa solver, and do not solve local
 * electrostatics, H-bond networks or solvation equilibria. They do not guarantee
 * the biologically dominant microstate. External pKa/protonation tools can feed
 * suggestions through `ExternalProtonationProvider` /
 * `suggestProtonationWithProvider` / `externalSuggestions`; their output is
 * likewise recorded as a model assumption with tool provenance, not ground truth.
 *
 * Extension point for follow-up #36 (N-terminal policy): pass policy options via
 * `ProtonationOptions` / `ComputeHydrogensOptions` and collect policy warnings via
 * the shared `warnings` string sinks and `ProtonationDecision.metadata`
 * (JSON-serializable string/number/boolean values).
 */
import type { AtomBond, AtomRecord } from '../domain/atoms';
import { buildSpatialGrid } from '../domain/spatialGrid';

export type HisStateId = 'HID' | 'HIE' | 'HIP';
export type AspStateId = 'protonated' | 'deprotonated';
export type GluStateId = 'protonated' | 'deprotonated';
export type CysStateId = 'thiol' | 'thiolate';
export type LysStateId = 'protonated' | 'neutral';
/** Canonical microstate identifiers stored in `ProtonationDecision.stateId`. */
export type ProtonationStateId =
  | HisStateId
  | AspStateId
  | GluStateId
  | CysStateId
  | LysStateId
  /** Conservative multi-constraint fallback (e.g. both His ring N coordinating). */
  | 'custom';

/** Common PDB/CCD microstate residue-name aliases accepted in override `state`. */
export type ProtonationStateAlias =
  | 'ASH'
  | 'ASP'
  | 'GLH'
  | 'GLU'
  | 'CYS'
  | 'CYM'
  | 'LYS'
  | 'LYN';

export type TitratableResn = 'HIS' | 'ASP' | 'GLU' | 'CYS' | 'LYS';

export type ProtonationDecisionSource =
  | 'default-template'
  | 'coordination-heuristic'
  | 'user-override'
  | 'external-provider';

export interface ProtonationDecision {
  /** `AtomRecord.residueKey` (`${chain}|${resi}`). */
  residueKey: string;
  chain: string;
  resSeq: number;
  insCode: string;
  /** Sequence identifier including insertion code (matches `AtomRecord.resi`). */
  resi: string;
  resn: string;
  stateId: ProtonationStateId;
  /** Expected TOTAL attached H count per side-chain target atom name. */
  perAtomTargets: Record<string, number>;
  /** Effective valence per target atom (e.g. 4 for LYS NZ ammonium, 3 for LYN). */
  perAtomValences: Record<string, number>;
  /** Expected formal charge per titratable atom (sums to `formalCharge`). */
  perAtomFormalCharges: Record<string, number>;
  /** Expected net formal charge of the titratable side chain. */
  formalCharge: number;
  source: ProtonationDecisionSource;
  ambiguous?: boolean;
  unsupportedReason?: string;
  assumptions: string[];
  warnings: string[];
  /** Optional JSON-safe metadata bag (extension seam for N-terminal policy etc.). */
  metadata?: Record<string, string | number | boolean>;
}

export interface ResidueStateOverride {
  /** Selection expression (e.g. `'chain A and resi 10'`) or `chain|resi` key. */
  selector?: string;
  /** Exact `AtomRecord.residueKey` (`${chain}|${resi}`). */
  residueKey?: string;
  chain?: string;
  resSeq?: number;
  insCode?: string;
  resn?: string;
  /** State token (`HID`/`HIE`/`HIP`, `protonated`/`deprotonated`, `thiol`/`thiolate`, `neutral`, or aliases `ASH`/`CYM`/`LYN`...). */
  state: string;
}

export interface ExternalProtonationSuggestion {
  /** Target `AtomRecord.residueKey`. */
  residueKey: string;
  /** Canonical state or supported alias (unknown states fall back with warning). */
  stateId: string;
  /** Tool name / version / parameter provenance recorded in `assumptions`. */
  sourceTool?: string;
  version?: string;
  parameters?: Record<string, string | number>;
  assumptions?: string[];
}

export interface ProtonationProviderInput {
  residues: ReadonlyArray<{
    residueKey: string;
    chain: string;
    resSeq: number;
    insCode: string;
    resn: string;
  }>;
  parameters?: Record<string, string | number>;
}

/** Pluggable external pKa / protonation tool interface (PROPKA, PDB2PQR, H++, ...). */
export interface ExternalProtonationProvider {
  readonly name: string;
  assign(
    input: ProtonationProviderInput,
  ): ReadonlyArray<ExternalProtonationSuggestion> | Promise<ReadonlyArray<ExternalProtonationSuggestion>>;
}

export interface ProtonationOptions {
  overrides?: ReadonlyArray<ResidueStateOverride>;
  /** `'auto'` (default) applies metal-coordination donor heuristics; `'off'` disables them. */
  coordinationPolicy?: 'auto' | 'off';
  externalSuggestions?: ReadonlyArray<ExternalProtonationSuggestion>;
  /** Synchronous provider shortcut; async providers go through `suggestProtonationWithProvider`. */
  externalProvider?: ExternalProtonationProvider;
  /** Scope decisions to residues touching these atom keys (used by `computeHydrogens`). */
  filter?: ReadonlySet<string>;
  /** Optional full selector evaluator (e.g. `ctx.resolveSelection` wrapper); fallback built-in parser used otherwise. */
  resolveSelector?: (selector: string) => ReadonlySet<string>;
  /** Optional collector array receiving JSON-serializable `ProtonationDecision` records. */
  protonationReport?: ProtonationDecision[];
  /** Optional sink collecting chemical assumption / conflict / ambiguity warning strings. */
  warnings?: string[];
}

export interface CoordinationSite {
  donorKey: string;
  metalKey: string;
  metalElem: string;
  distance: number;
  source: 'typed-bond' | 'geometry-heuristic';
}

export const PROTONATION_DEFAULT_ASSUMPTION =
  'Default side-chain template is a fixed pH-7 chemical heuristic, not a pKa solver and not a guarantee of the biologically dominant microstate.';

const TITRATABLE_RESNS = new Set<string>(['HIS', 'ASP', 'GLU', 'CYS', 'LYS']);

export function isTitratableResn(resn: string): resn is TitratableResn {
  return TITRATABLE_RESNS.has(resn.toUpperCase());
}

/** Metal elements (aligned with `src/selection/evaluate.ts`; P and halogens are not metals). */
const METAL_ELEMENTS = new Set([
  'LI', 'NA', 'K', 'RB', 'CS', 'BE', 'MG', 'CA', 'SR', 'BA',
  'SC', 'TI', 'V', 'CR', 'MN', 'FE', 'CO', 'NI', 'CU', 'ZN',
  'Y', 'ZR', 'NB', 'MO', 'TC', 'RU', 'RH', 'PD', 'AG', 'CD',
  'AL', 'GA', 'IN', 'SN', 'TL', 'PB', 'BI',
  'LA', 'CE', 'PR', 'ND', 'SM', 'EU', 'GD', 'TB', 'DY', 'HO', 'ER', 'TM', 'YB', 'LU',
  'HF', 'TA', 'W', 'RE', 'OS', 'IR', 'PT', 'AU', 'HG', 'U',
]);

export function isMetalElem(elem: string): boolean {
  return METAL_ELEMENTS.has(elem.toUpperCase());
}

/**
 * Geometric metal-coordination donor window (Å). Upper bound 3.0 matches Mol*'s
 * `ContactProviderParams['metal-coordination']` `distanceMax` default; lower
 * bound excludes overlaps. Typed `'metal-coordination'` bonds are honored even
 * outside this window (e.g. elongated Jahn–Teller or low-resolution contacts).
 */
export const METAL_COORD_MIN_DISTANCE = 1.5;
export const METAL_COORD_MAX_DISTANCE = 3.0;
const METAL_COORD_MIN_SQ = METAL_COORD_MIN_DISTANCE * METAL_COORD_MIN_DISTANCE;
const METAL_COORD_MAX_SQ = METAL_COORD_MAX_DISTANCE * METAL_COORD_MAX_DISTANCE;

interface MicrostateSpec {
  stateId: ProtonationStateId;
  targets: Record<string, number>;
  valences: Record<string, number>;
  formalCharges: Record<string, number>;
  netCharge: number;
  note: string;
}

const HIS_VALENCES = { ND1: 3, NE2: 3 };
const MICROSTATE_MODEL: Record<TitratableResn, Record<string, MicrostateSpec>> = {
  HIS: {
    HID: {
      stateId: 'HID',
      targets: { ND1: 1, NE2: 0 },
      valences: HIS_VALENCES,
      formalCharges: { ND1: 0, NE2: 0 },
      netCharge: 0,
      note: 'Neutral histidine tautomer HID: ND1 protonated (HD1), NE2 unprotonated (lone-pair donor).',
    },
    HIE: {
      stateId: 'HIE',
      targets: { ND1: 0, NE2: 1 },
      valences: HIS_VALENCES,
      formalCharges: { ND1: 0, NE2: 0 },
      netCharge: 0,
      note: 'Neutral histidine tautomer HIE: NE2 protonated (HE2), ND1 unprotonated (lone-pair donor).',
    },
    HIP: {
      stateId: 'HIP',
      targets: { ND1: 1, NE2: 1 },
      valences: HIS_VALENCES,
      formalCharges: { ND1: 0, NE2: 1 },
      netCharge: 1,
      note: 'Protonated imidazolium HIP: both ND1 (HD1) and NE2 (HE2) carry H; net +1 formal charge on NE2 (CCD HIP convention).',
    },
  },
  ASP: {
    deprotonated: {
      stateId: 'deprotonated',
      targets: { OD1: 0, OD2: 0 },
      valences: { OD1: 2, OD2: 2 },
      formalCharges: { OD1: 0, OD2: -1 },
      netCharge: -1,
      note: 'Aspartate carboxylate (ASP / ASP-): 0 H on OD1/OD2, net -1 formal charge (reference oxygen OD2; resonance-delocalized in reality).',
    },
    protonated: {
      stateId: 'protonated',
      targets: { OD1: 0, OD2: 1 },
      valences: { OD1: 2, OD2: 2 },
      formalCharges: { OD1: 0, OD2: 0 },
      netCharge: 0,
      note: 'Protonated aspartic acid (ASH): carboxyl OH conventionally placed on OD2 (HD2), OD1 0 H; net 0. Conformer choice is a modeling assumption.',
    },
  },
  GLU: {
    deprotonated: {
      stateId: 'deprotonated',
      targets: { OE1: 0, OE2: 0 },
      valences: { OE1: 2, OE2: 2 },
      formalCharges: { OE1: 0, OE2: -1 },
      netCharge: -1,
      note: 'Glutamate carboxylate (GLU / GLU-): 0 H on OE1/OE2, net -1 formal charge (reference oxygen OE2; resonance-delocalized in reality).',
    },
    protonated: {
      stateId: 'protonated',
      targets: { OE1: 0, OE2: 1 },
      valences: { OE1: 2, OE2: 2 },
      formalCharges: { OE1: 0, OE2: 0 },
      netCharge: 0,
      note: 'Protonated glutamic acid (GLH): carboxyl OH conventionally placed on OE2 (HE2), OE1 0 H; net 0. Conformer choice is a modeling assumption.',
    },
  },
  CYS: {
    thiol: {
      stateId: 'thiol',
      targets: { SG: 1 },
      valences: { SG: 2 },
      formalCharges: { SG: 0 },
      netCharge: 0,
      note: 'Neutral cysteine thiol (CYS / SH): SG carries 1 H (HG), formal charge 0.',
    },
    thiolate: {
      stateId: 'thiolate',
      targets: { SG: 0 },
      valences: { SG: 2 },
      formalCharges: { SG: -1 },
      netCharge: -1,
      note: 'Cysteine thiolate (CYM / S-): SG carries 0 H, formal charge -1 on SG. Sulfur pKa is ~8.3 in water; local environment can shift it.',
    },
  },
  LYS: {
    protonated: {
      stateId: 'protonated',
      targets: { NZ: 3 },
      valences: { NZ: 4 },
      formalCharges: { NZ: 1 },
      netCharge: 1,
      note: 'Protonated lysine ammonium (LYS): NZ carries 3 H (HZ1/HZ2/HZ3), valence 4, formal charge +1 on NZ.',
    },
    neutral: {
      stateId: 'neutral',
      targets: { NZ: 2 },
      valences: { NZ: 3 },
      formalCharges: { NZ: 0 },
      netCharge: 0,
      note: 'Neutral lysine amine (LYN): NZ carries 2 H (named HZ2/HZ3 by the legacy hydrogenNames k=2 rule), valence 3, formal charge 0.',
    },
  },
};

/** Human-readable list of supported override state tokens for error messages. */
export const SUPPORTED_PROTONATION_STATE_DESCRIPTION =
  'HIS: HID/HIE/HIP; ASP: protonated (ASH) / deprotonated (ASP); GLU: protonated (GLH) / deprotonated (GLU); CYS: thiol (CYS/SH) / thiolate (CYM/S-); LYS: protonated (LYS) / neutral (LYN)';

/**
 * Validate and canonicalize a raw state token without checking residue type.
 * Throws a descriptive Error on unknown tokens (never silently ignores typos).
 */
export function parseProtonationStateToken(rawState: string): ProtonationStateId {
  const lower = rawState.trim().toLowerCase();
  const upper = rawState.trim().toUpperCase();
  if (upper === 'HID' || upper === 'HIE' || upper === 'HIP') return upper as HisStateId;
  if (lower === 'protonated' || upper === 'ASH' || upper === 'GLH' || upper === 'LYS' || upper === 'LYS+') return 'protonated';
  if (lower === 'deprotonated' || upper === 'ASP' || upper === 'ASP-' || upper === 'GLU' || upper === 'GLU-') return 'deprotonated';
  if (lower === 'thiol' || upper === 'CYS' || upper === 'SH') return 'thiol';
  if (lower === 'thiolate' || upper === 'CYM' || upper === 'S-') return 'thiolate';
  if (lower === 'neutral' || upper === 'LYN') return 'neutral';
  throw new Error(`Unknown protonation state '${rawState}'. Supported states: ${SUPPORTED_PROTONATION_STATE_DESCRIPTION}`);
}

export function normalizeProtonationState(resn: string, rawState: string): ProtonationStateId {
  const rn = resn.toUpperCase();
  const id = parseProtonationStateToken(rawState);
  if (!isTitratableResn(rn)) {
    throw new Error(
      `Cannot override protonation state on non-titratable residue '${resn}'. Supported residues: HIS, ASP, GLU, CYS, LYS.`,
    );
  }
  if (rn === 'HIS' && (id === 'HID' || id === 'HIE' || id === 'HIP')) return id;
  if ((rn === 'ASP' || rn === 'GLU') && (id === 'protonated' || id === 'deprotonated')) return id;
  if (rn === 'CYS' && (id === 'thiol' || id === 'thiolate')) return id;
  if (rn === 'LYS' && (id === 'protonated' || id === 'neutral')) return id;
  throw new Error(`Protonation state '${rawState}' is not valid for ${resn}. Supported states: ${SUPPORTED_PROTONATION_STATE_DESCRIPTION}`);
}

function specFor(resn: TitratableResn, stateId: ProtonationStateId): MicrostateSpec {
  return MICROSTATE_MODEL[resn][stateId]!;
}

/** Distance helper. */
function distance(a: AtomRecord, b: AtomRecord): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

function isHeavyAtom(a: AtomRecord): boolean {
  const e = a.elem.toUpperCase();
  return e !== 'H' && e !== 'D';
}

function altlocCompatible(a: AtomRecord, b: AtomRecord): boolean {
  return !a.altloc || !b.altloc || a.altloc === b.altloc;
}

/** True when a bond object carries typed `kind: 'metal-coordination'` (PR-C1 field). */
export function isMetalCoordinationBond(bond: AtomBond): boolean {
  return (bond as AtomBond & { kind?: string }).kind === 'metal-coordination';
}

/**
 * Layer 1: metal-coordination perception. Combines explicit typed
 * `kind: 'metal-coordination'` bonds (`source: 'typed-bond'`, recognized at any
 * bond distance) with geometric N/O/S donor contacts within [1.5, 3.0] Å
 * (`source: 'geometry-heuristic'`). Same donor–metal pair is reported once with
 * `typed-bond` provenance preferred. Output is sorted deterministically.
 */
export function perceiveCoordination(
  atoms: ReadonlyArray<AtomRecord>,
  bonds: ReadonlyArray<AtomBond>,
): CoordinationSite[] {
  const byKey = new Map(atoms.map((a) => [a.key, a]));
  const sitesByPair = new Map<string, CoordinationSite>();
  for (const bond of bonds) {
    if (!isMetalCoordinationBond(bond)) continue;
    const a = byKey.get(bond.a);
    const b = byKey.get(bond.b);
    if (!a || !b || !isHeavyAtom(a) || !isHeavyAtom(b)) continue;
    const aMetal = isMetalElem(a.elem);
    const bMetal = isMetalElem(b.elem);
    if (aMetal === bMetal) continue;
    const metal = aMetal ? a : b;
    const donor = aMetal ? b : a;
    const pairKey = `${donor.key}|${metal.key}`;
    if (!sitesByPair.has(pairKey)) {
      sitesByPair.set(pairKey, {
        donorKey: donor.key,
        metalKey: metal.key,
        metalElem: metal.elem.toUpperCase(),
        distance: distance(donor, metal),
        source: 'typed-bond',
      });
    }
  }
  const metals = atoms.filter((a) => isMetalElem(a.elem));
  if (metals.length > 0) {
    const grid = buildSpatialGrid(metals, METAL_COORD_MAX_DISTANCE);
    for (const a of atoms) {
      const elem = a.elem.toUpperCase();
      if (elem !== 'N' && elem !== 'O' && elem !== 'S') continue;
      if (!isHeavyAtom(a)) continue;
      const hits = grid.find(a.x, a.y, a.z, METAL_COORD_MAX_DISTANCE);
      for (let i = 0; i < hits.count; i++) {
        const m = metals[hits.indices[i]!];
        if (!m || !altlocCompatible(a, m)) continue;
        const dx = a.x - m.x;
        const dy = a.y - m.y;
        const dz = a.z - m.z;
        const d2 = dx * dx + dy * dy + dz * dz;
        if (d2 < METAL_COORD_MIN_SQ || d2 > METAL_COORD_MAX_SQ) continue;
        const pairKey = `${a.key}|${m.key}`;
        if (!sitesByPair.has(pairKey)) {
          sitesByPair.set(pairKey, {
            donorKey: a.key,
            metalKey: m.key,
            metalElem: m.elem.toUpperCase(),
            distance: Math.sqrt(d2),
            source: 'geometry-heuristic',
          });
        }
      }
    }
  }
  return [...sitesByPair.values()].sort((x, y) =>
    x.donorKey === y.donorKey ? x.metalKey.localeCompare(y.metalKey) : x.donorKey.localeCompare(y.donorKey),
  );
}

/** Geometric N/O/S metal-coordinating donor atom keys within [1.5, 3.0] Å. */
export function findMetalCoordinatingDonors(atoms: ReadonlyArray<AtomRecord>): ReadonlySet<string> {
  return new Set(perceiveCoordination(atoms, []).map((s) => s.donorKey));
}

// ---------------------------------------------------------------------------
// Minimal pure selector matching for `ResidueStateOverride.selector` when no
// external `resolveSelector` callback is supplied. Supports `chain`, `resi`,
// `resn`, `name`, `ins` field clauses combined with `and`/`or`/`not`, bare
// residue sequence numbers (`10`), and `chain|resi` residue keys.

type ResiduePredicate = (atom: AtomRecord) => boolean;

function tokenizeMiniSelector(input: string): string[] {
  return input
    .replace(/\(/g, ' ( ')
    .replace(/\)/g, ' ) ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

function fieldPredicate(field: string, value: string): ResiduePredicate {
  const f = field.toLowerCase();
  if (f === 'chain' || f === 'c.') return (a) => a.chain === value;
  if (f === 'resi' || f === 'i.' || f === 'resid') {
    const parts = value.split('+').map((s) => s.trim());
    return (a) => parts.includes(a.resi) || parts.includes(String(a.resSeq));
  }
  if (f === 'resn' || f === 'r.') return (a) => a.resn.toUpperCase() === value.toUpperCase();
  if (f === 'name' || f === 'n.') return (a) => a.name.toUpperCase() === value.toUpperCase();
  if (f === 'ins') {
    const ic = value === '.' || value === '?' ? '' : value;
    return (a) => (a.insCode || '') === ic;
  }
  throw new Error(`Unsupported protonation override selector field '${field}'. Use chain/resi/resn/name/ins (or provide resolveSelector).`);
}

function parseMiniSelector(selector: string): ResiduePredicate {
  const tokens = tokenizeMiniSelector(selector);
  let pos = 0;
  const peek = (): string | undefined => tokens[pos];
  const consume = (): string => tokens[pos++]!;

  const parsePrimary = (): ResiduePredicate => {
    const t = peek();
    if (!t) throw new Error(`Unexpected end of override selector '${selector}'.`);
    if (t === '(') {
      consume();
      const inner = parseOr();
      if (peek() !== ')') throw new Error(`Unbalanced parentheses in override selector '${selector}'.`);
      consume();
      return inner;
    }
    if (t === 'not') {
      consume();
      const inner = parsePrimary();
      return (a) => !inner(a);
    }
    consume();
    if (t.includes('|')) return (a) => a.residueKey === t;
    if (/^\d+[A-Za-z]?$/.test(t)) return (a) => a.resi === t || a.resSeq === Number.parseInt(t, 10);
    const v = consume();
    if (!v) throw new Error(`Missing value for '${t}' in override selector '${selector}'.`);
    return fieldPredicate(t, v);
  };
  const parseAnd = (): ResiduePredicate => {
    let left = parsePrimary();
    while (peek() === 'and') {
      consume();
      const right = parsePrimary();
      const prev = left;
      left = (a) => prev(a) && right(a);
    }
    return left;
  };
  const parseOr = (): ResiduePredicate => {
    let left = parseAnd();
    while (peek() === 'or') {
      consume();
      const right = parseAnd();
      const prev = left;
      left = (a) => prev(a) || right(a);
    }
    return left;
  };
  const pred = parseOr();
  if (pos !== tokens.length) throw new Error(`Unexpected token '${tokens[pos]}' in override selector '${selector}'.`);
  return pred;
}

function overrideLabel(override: ResidueStateOverride): string {
  if (override.selector) return `selector '${override.selector}'`;
  if (override.residueKey) return `residueKey '${override.residueKey}'`;
  return `chain=${override.chain ?? '*'} resSeq=${override.resSeq ?? '*'} resn=${override.resn ?? '*'}`;
}

interface ResidueGroup {
  residueKey: string;
  chain: string;
  resSeq: number;
  insCode: string;
  resi: string;
  resn: string;
  isPolymer: boolean;
  atoms: AtomRecord[];
}

/** Run an external provider (sync or async) and return normalized suggestions for `ProtonationOptions.externalSuggestions`. */
export async function suggestProtonationWithProvider(
  provider: ExternalProtonationProvider,
  atoms: ReadonlyArray<AtomRecord>,
  options?: { parameters?: Record<string, string | number> },
): Promise<ReadonlyArray<ExternalProtonationSuggestion>> {
  const seen = new Set<string>();
  const residues: ProtonationProviderInput['residues'][number][] = [];
  for (const a of atoms) {
    if (!a.isPolymer || !isTitratableResn(a.resn) || seen.has(a.residueKey)) continue;
    seen.add(a.residueKey);
    residues.push({ residueKey: a.residueKey, chain: a.chain, resSeq: a.resSeq, insCode: a.insCode || '', resn: a.resn });
  }
  return await provider.assign({ residues, ...(options?.parameters ? { parameters: options.parameters } : {}) });
}

function cloneSpecFields(spec: MicrostateSpec): Pick<
  ProtonationDecision,
  'stateId' | 'perAtomTargets' | 'perAtomValences' | 'perAtomFormalCharges' | 'formalCharge'
> {
  return {
    stateId: spec.stateId,
    perAtomTargets: { ...spec.targets },
    perAtomValences: { ...spec.valences },
    perAtomFormalCharges: { ...spec.formalCharges },
    formalCharge: spec.netCharge,
  };
}

/**
 * Layer 2: pure protonation / tautomer microstate assignment.
 * Returns one `ProtonationDecision` per titratable polymer residue in scope
 * (residues touching `options.filter`, or all titratable polymer residues when
 * no filter is given). Also pushes decisions to `options.protonationReport`
 * and warnings to `options.warnings` when those collectors are supplied.
 */
export function assignProtonationStates(
  atoms: ReadonlyArray<AtomRecord>,
  bonds: ReadonlyArray<AtomBond>,
  options?: ProtonationOptions,
): ProtonationDecision[] {
  const groups = new Map<string, ResidueGroup>();
  for (const a of atoms) {
    let g = groups.get(a.residueKey);
    if (!g) {
      g = {
        residueKey: a.residueKey,
        chain: a.chain,
        resSeq: a.resSeq,
        insCode: a.insCode || '',
        resi: a.resi,
        resn: a.resn,
        isPolymer: a.isPolymer,
        atoms: [],
      };
      groups.set(a.residueKey, g);
    }
    g.atoms.push(a);
  }

  const coordSites = perceiveCoordination(atoms, bonds);
  const coordinationPolicy = options?.coordinationPolicy ?? 'auto';
  const inScope = (g: ResidueGroup): boolean =>
    !options?.filter || g.atoms.some((a) => options.filter!.has(a.key));

  // Validate and resolve user overrides up front.
  const userStateByResidue = new Map<string, { stateId: ProtonationStateId; rawState: string }>();
  const overrideGlobalWarnings: string[] = [];
  for (const override of options?.overrides ?? []) {
    // Validate token syntax first even if selector later matches nothing.
    parseProtonationStateToken(override.state);
    let matched: ResidueGroup[] = [];
    if (override.residueKey) {
      const g = groups.get(override.residueKey);
      if (g) matched = [g];
    } else if (!override.selector && (override.chain !== undefined || override.resSeq !== undefined || override.resn !== undefined)) {
      matched = [...groups.values()].filter((g) => {
        if (override.chain !== undefined && g.chain !== override.chain) return false;
        if (override.resSeq !== undefined && g.resSeq !== override.resSeq) return false;
        if (override.insCode !== undefined && g.insCode !== (override.insCode || '')) return false;
        if (override.resn !== undefined && g.resn.toUpperCase() !== override.resn.toUpperCase()) return false;
        return g.isPolymer;
      });
    } else if (override.selector) {
      const sel = override.selector.trim();
      if (sel.includes('|') && !/\s/.test(sel)) {
        const g = groups.get(sel);
        matched = g ? [g] : [];
      } else {
        const atomKeys = options?.resolveSelector ? options.resolveSelector(sel) : undefined;
        const pred = atomKeys ? undefined : parseMiniSelector(sel);
        matched = [...groups.values()].filter((g) => {
          if (!g.isPolymer) return false;
          if (atomKeys) return g.atoms.some((a) => atomKeys.has(a.key));
          if (override.resn && g.resn.toUpperCase() !== override.resn.toUpperCase()) return false;
          return g.atoms.some((a) => pred!(a));
        });
      }
    }
    if (matched.length === 0) {
      overrideGlobalWarnings.push(
        `h_add: protonation override (${overrideLabel(override)}) state '${override.state}' matched no residues.`,
      );
      continue;
    }
    // Validate state against matched residue types immediately so invalid user
    // overrides fail loudly instead of being silently dropped.
    for (const g of matched) {
      normalizeProtonationState(g.resn, override.state);
    }
    const scoped = matched.filter((g) => inScope(g) && g.isPolymer);
    const skipped = matched.filter((g) => !inScope(g) || !g.isPolymer);
    if (skipped.length > 0) {
      const labels = skipped.slice(0, 6).map((g) => `${g.resn} ${g.chain}:${g.resi}`).join(', ');
      overrideGlobalWarnings.push(
        `h_add: protonation override (${overrideLabel(override)}, state '${override.state}') skipped ${skipped.length} residue(s) outside the current h_add selection: ${labels}${skipped.length > 6 ? ', ...' : ''}.`,
      );
    }
    for (const g of scoped) {
      const stateId = normalizeProtonationState(g.resn, override.state);
      const prev = userStateByResidue.get(g.residueKey);
      if (prev && prev.rawState !== override.state) {
        overrideGlobalWarnings.push(
          `h_add: multiple protonation overrides matched ${g.resn} ${g.chain}:${g.resi} ('${prev.rawState}' and '${override.state}'); using '${override.state}' (later rule wins).`,
        );
      }
      userStateByResidue.set(g.residueKey, { stateId, rawState: override.state });
    }
  }

  // External provider suggestions (explicit externalSuggestions + sync externalProvider).
  const externalByResidue = new Map<string, ExternalProtonationSuggestion>();
  const externalWarnings: string[] = [];
  const collectExternal = (suggestions: ReadonlyArray<ExternalProtonationSuggestion>): void => {
    for (const s of suggestions) externalByResidue.set(s.residueKey, s);
  };
  if (options?.externalSuggestions) collectExternal(options.externalSuggestions);
  if (options?.externalProvider) {
    const providerInput: ProtonationProviderInput = {
      residues: [...groups.values()]
        .filter((g) => g.isPolymer && isTitratableResn(g.resn) && inScope(g))
        .map((g) => ({ residueKey: g.residueKey, chain: g.chain, resSeq: g.resSeq, insCode: g.insCode, resn: g.resn })),
    };
    const out = options.externalProvider.assign(providerInput);
    if (Array.isArray(out)) collectExternal(out);
    else externalWarnings.push(`h_add: external provider '${options.externalProvider.name}' returned a Promise in synchronous computeHydrogens; run suggestProtonationWithProvider first and pass externalSuggestions.`);
  }

  const decisions: ProtonationDecision[] = [];
  const pushedWarnings: string[] = [...overrideGlobalWarnings, ...externalWarnings];

  for (const g of groups.values()) {
    if (!g.isPolymer || !isTitratableResn(g.resn) || !inScope(g)) continue;
    const resn = g.resn;
    const resLabel = `${resn} ${g.chain}:${g.resi}`;

    // Coordination sites on this residue's atoms (coordination is donor-centric).
    const atomKeys = new Set(g.atoms.map((a) => a.key));
    const residueSites = coordinationPolicy !== 'off' ? coordSites.filter((s) => atomKeys.has(s.donorKey)) : [];
    const sitesByAtomName = new Map<string, CoordinationSite[]>();
    const atomByKey = new Map(g.atoms.map((a) => [a.key, a]));
    const allAtomByKey = new Map(atoms.map((a) => [a.key, a]));
    for (const s of residueSites) {
      const donorAtom = atomByKey.get(s.donorKey)!;
      const list = sitesByAtomName.get(donorAtom.name) ?? [];
      list.push(s);
      sitesByAtomName.set(donorAtom.name, list);
    }

    const userOverride = userStateByResidue.get(g.residueKey);
    const ext = externalByResidue.get(g.residueKey);
    let decision: ProtonationDecision;

    const makeDefaultDecision = (): ProtonationDecision => {
      const defaultState: ProtonationStateId =
        resn === 'HIS' ? 'HIE' : resn === 'CYS' ? 'thiol' : resn === 'LYS' ? 'protonated' : 'deprotonated';
      const spec = specFor(resn, defaultState);
      const assumptions = [PROTONATION_DEFAULT_ASSUMPTION, spec.note];
      if (residueSites.length > 0 && (resn === 'ASP' || resn === 'GLU')) {
        assumptions.push('Carboxylate oxygen contacts a metal; kept default deprotonated 0-H template (no carboxylate pKa model).');
      }
      return {
        residueKey: g.residueKey,
        chain: g.chain,
        resSeq: g.resSeq,
        insCode: g.insCode,
        resi: g.resi,
        resn,
        ...cloneSpecFields(spec),
        source: 'default-template',
        assumptions,
        warnings: [],
      };
    };

    if (userOverride) {
      const spec = specFor(resn, userOverride.stateId);
      const warnings: string[] = [];
      const assumptions = [
        `User-specified protonation override '${userOverride.rawState}' applied (precedence over coordination and default heuristics).`,
        spec.note,
      ];
      // Conflict check: override places H on an atom that is a metal donor contact.
      for (const [atomName, target] of Object.entries(spec.targets)) {
        if (target <= 0) continue;
        for (const atom of g.atoms) {
          if (atom.name !== atomName) continue;
          const atomSite = residueSites.find((s) => {
            if (s.donorKey !== atom.key) return false;
            const m = allAtomByKey.get(s.metalKey);
            return m ? altlocCompatible(atom, m) : true;
          });
          if (!atomSite) continue;
          const metalAtom = allAtomByKey.get(atomSite.metalKey);
          const metalLabel = metalAtom
            ? `${atomSite.metalElem} (${metalAtom.chain}:${metalAtom.resi})`
            : atomSite.metalElem;
          const msg =
            resn === 'CYS' && atomName === 'SG'
              ? `h_add: protonation override '${userOverride.rawState}' on CYS ${g.chain}:${g.resi} places H on SG, which coordinates ${metalLabel} at ${atomSite.distance.toFixed(2)} Å (overrides default thiolate coordination assumption; conflict/assumption warning — verify metal site chemistry).`
              : `h_add: protonation override '${userOverride.rawState}' on ${resLabel} places an H on ${atomName}, which coordinates ${metalLabel} at ${atomSite.distance.toFixed(2)} Å; user override kept (override vs metal coordination conflict).`;
          if (!warnings.includes(msg)) warnings.push(msg);
        }
      }
      decision = {
        residueKey: g.residueKey,
        chain: g.chain,
        resSeq: g.resSeq,
        insCode: g.insCode,
        resi: g.resi,
        resn,
        ...cloneSpecFields(spec),
        source: 'user-override',
        assumptions,
        warnings,
      };
    } else if (ext) {
      let normalized: ProtonationStateId | null = null;
      try {
        normalized = normalizeProtonationState(resn, ext.stateId);
      } catch {
        normalized = null;
      }
      if (normalized && normalized !== 'custom') {
        const spec = specFor(resn, normalized);
        const tool = ext.sourceTool ?? options?.externalProvider?.name ?? 'external-provider';
        const provenance = `External suggestion from ${tool}${ext.version ? ` v${ext.version}` : ''}${ext.parameters ? ` parameters=${JSON.stringify(ext.parameters)}` : ''} (model output with its own assumptions, not ground truth).`;
        const assumptions = [provenance, spec.note, ...(ext.assumptions ?? [])];
        if (coordinationPolicy !== 'off' && residueSites.length > 0) {
          assumptions.push('Note: metal-coordinating donor contacts exist on this residue; external suggestion kept per precedence (review compatibility).');
        }
        decision = {
          residueKey: g.residueKey,
          chain: g.chain,
          resSeq: g.resSeq,
          insCode: g.insCode,
          resi: g.resi,
          resn,
          ...cloneSpecFields(spec),
          source: 'external-provider',
          assumptions,
          warnings: [],
        };
      } else {
        decision = makeDefaultDecision();
        const reason = `External provider suggested unsupported state '${ext.stateId}' for ${resLabel}; fell back to default template.`;
        decision.unsupportedReason = reason;
        decision.warnings = [`h_add: ${reason}`];
      }
    } else if (resn === 'HIS' && (sitesByAtomName.get('ND1')?.length || sitesByAtomName.get('NE2')?.length)) {
      const nd1Sites = sitesByAtomName.get('ND1') ?? [];
      const ne2Sites = sitesByAtomName.get('NE2') ?? [];
      const nd1Coord = nd1Sites.length > 0;
      const ne2Coord = ne2Sites.length > 0;
      if (nd1Coord && ne2Coord) {
        const base = specFor(resn, 'HIE');
        const warning = `h_add: HIS ${g.chain}:${g.resi} has both ND1 and NE2 metal-coordinating; left both 0 H (ambiguous microstate; use protonation override to force a specific state).`;
        decision = {
          residueKey: g.residueKey,
          chain: g.chain,
          resSeq: g.resSeq,
          insCode: g.insCode,
          resi: g.resi,
          resn,
          ...cloneSpecFields(base),
          stateId: 'custom',
          perAtomTargets: { ND1: 0, NE2: 0 },
          source: 'coordination-heuristic',
          ambiguous: true,
          unsupportedReason: 'Both ND1 and NE2 are metal-coordination donors; standard neutral HID/HIE tautomers would protonate a metal donor.',
          assumptions: [
            'Conservative assignment: both ring nitrogens left unprotonated (0 H) because both coordinate metals; imidazolium charge is not imposed by a geometric heuristic.',
          ],
          warnings: [warning],
        };
      } else if (ne2Coord) {
        const spec = specFor(resn, 'HID');
        const d = ne2Sites[0]!.distance.toFixed(2);
        decision = {
          residueKey: g.residueKey,
          chain: g.chain,
          resSeq: g.resSeq,
          insCode: g.insCode,
          resi: g.resi,
          resn,
          ...cloneSpecFields(spec),
          source: 'coordination-heuristic',
          assumptions: [
            `Metal-coordination heuristic: NE2 coordinates ${ne2Sites[0]!.metalElem} at ~${d} Å, so NE2 is left unprotonated and ND1 is protonated (HID tautomer, HD1). Coordination geometry heuristic, not a pKa calculation.`,
            spec.note,
          ],
          warnings: [],
        };
      } else {
        const spec = specFor(resn, 'HIE');
        const d = nd1Sites[0]!.distance.toFixed(2);
        decision = {
          residueKey: g.residueKey,
          chain: g.chain,
          resSeq: g.resSeq,
          insCode: g.insCode,
          resi: g.resi,
          resn,
          ...cloneSpecFields(spec),
          source: 'coordination-heuristic',
          assumptions: [
            `Metal-coordination heuristic: ND1 coordinates ${nd1Sites[0]!.metalElem} at ~${d} Å, so ND1 is left unprotonated and NE2 is protonated (HIE tautomer, HE2). Coordination geometry heuristic, not a pKa calculation.`,
            spec.note,
          ],
          warnings: [],
        };
      }
    } else if (resn === 'CYS' && sitesByAtomName.get('SG')?.length) {
      const sgSites = sitesByAtomName.get('SG')!;
      const spec = specFor('CYS', 'thiolate');
      const metals = [...new Set(sgSites.map((s) => s.metalElem))].join(', ');
      const warning = `h_add: CYS ${g.chain}:${g.resi} SG is metal-coordinating (${metals}); treated as thiolate (0 H on SG; expected formal charge -1 on SG — default h_add records this in report without rewriting source charge; neutral thiol coordination is also possible via protonation override state thiol).`;
      decision = {
        residueKey: g.residueKey,
        chain: g.chain,
        resSeq: g.resSeq,
        insCode: g.insCode,
        resi: g.resi,
        resn,
        ...cloneSpecFields(spec),
        source: 'coordination-heuristic',
        assumptions: [
          `Default coordination policy models metal-bound Cys SG as thiolate (S-) with formal charge -1; neutral Cys-SH metal ligands exist and can be selected with override state thiol. Not an oxidation-state/pKa solver.`,
          spec.note,
        ],
        warnings: [warning],
      };
    } else {
      decision = makeDefaultDecision();
    }

    decisions.push(decision);
    for (const w of decision.warnings) pushedWarnings.push(w);
  }

  if (options?.protonationReport) options.protonationReport.push(...decisions);
  if (options?.warnings) options.warnings.push(...pushedWarnings);
  return decisions;
}
