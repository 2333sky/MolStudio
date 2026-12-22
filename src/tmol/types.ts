/**
 * Typed contract of the MolStudio TMol provider.
 *
 * TMol (RosettaCommons/tmol) is a PyTorch Rosetta energy/packing engine and
 * cannot run in a browser, so this tool talks to the native MolStudio provider
 * (`/v1/*`, protocol `molstudio.compute/1`). Everything the UI and the command
 * layer exchange with that service is described here; nothing in this folder
 * invents results.
 *
 * A task is one flat object: the operation, the structure text with its input
 * format, a seed, the artifact format, and only the parameters that operation
 * accepts. The provider refuses anything else, so an unknown key here is a bug
 * rather than a silently ignored option.
 */

/** Protocol this client speaks; a provider that reports another one is refused. */
export const TMOL_PROTOCOL = 'molstudio.compute/1';

/** Operations the provider may advertise. */
export type TmolOperation =
  | 'tmol.score'
  | 'tmol.gradients'
  | 'tmol.repack'
  | 'tmol.minimize'
  | 'tmol.relax'
  | 'tmol.edit'
  | 'tmol.batch';

/** The actions the studio exposes. */
export type TmolActionId = 'score' | 'gradients' | 'repack' | 'minimize' | 'relax' | 'mutate';

export const TMOL_ACTIONS: readonly TmolActionId[] = [
  'score',
  'gradients',
  'repack',
  'minimize',
  'relax',
  'mutate',
];

/** Actions that return new coordinates; everything else preserves the input. */
export const TMOL_EDIT_ACTIONS: readonly TmolActionId[] = ['repack', 'minimize', 'relax', 'mutate'];

export function isTmolActionId(value: string): value is TmolActionId {
  return (TMOL_ACTIONS as readonly string[]).includes(value);
}

export function isTmolEditAction(value: TmolActionId): boolean {
  return (TMOL_EDIT_ACTIONS as readonly string[]).includes(value);
}

/** Typed settings shared by the panel and the command surface. */
export interface TmolSettings {
  /** Repack shell around a mutation in Å; `tmol.edit` only. */
  shell_angstrom?: number;
  /** Deterministic run seed; every task carries one. */
  seed?: number;
  /** Minimization space. */
  space?: 'cartesian' | 'chi';
  /** Minimization / relax iteration cap. */
  max_iterations?: number;
  /** Relax rounds. */
  num_repeats?: number;
}

export type TmolInputFormat = 'pdb' | 'cif';
export type TmolOutputFormat = 'pdb' | 'cif';

/** One residue named by chain and residue identifier (insertion code included). */
export interface TmolResidueSelector {
  chain: string;
  resi: string;
}

/** One point substitution requested by `tmol mutate`. */
export interface TmolSubstitution extends TmolResidueSelector {
  /** Three-letter residue name to build, e.g. `VAL`. */
  to: string;
}

/** A caller-defined score group. */
export interface TmolGroup {
  name: string;
  residues: TmolResidueSelector[];
}

/** Flat task posted to the provider. */
export interface TmolTask {
  operation: TmolOperation;
  seed: number;
  structure: string;
  input_format: TmolInputFormat;
  output_format: TmolOutputFormat;
  repack?: TmolResidueSelector[];
  repack_all?: boolean;
  replacements?: TmolSubstitution[];
  shell_angstrom?: number;
  space?: 'cartesian' | 'chi';
  max_iterations?: number;
  num_repeats?: number;
  groups?: TmolGroup[];
}

export interface TmolCapabilities {
  protocol?: string;
  version: string;
  operations: string[];
  platform: string;
  tmol_device: string;
  /** Workers warmed up and answering; null when the provider does not say. */
  ready: boolean | null;
  formats: string[];
  maxResidues: number | null;
  maxAtoms: number | null;
  maxBatch: number | null;
}

/** Pre-flight report; `ok === false` blocks every `tmol.*` job. */
export interface TmolInspectReport {
  ok: boolean;
  blockers: string[];
  warnings: string[];
  atomCount: number;
  residueCount: number;
  chains: string[];
  /** Numbering the provider trusts: `auth`, `label`, or null when unknown. */
  identity: string | null;
}

export type TmolJobState = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';

export interface TmolScoreTerm {
  name: string;
  value: number;
  weight: number | null;
}

export interface TmolResidueRef {
  chain: string;
  resi: string;
  resn: string;
}

export interface TmolResidueScore extends TmolResidueRef {
  score: number;
}

export interface TmolResiduePair {
  a: TmolResidueRef;
  b: TmolResidueRef;
  score: number;
}

export interface TmolArtifact {
  /** File name, e.g. `final.pdb` or `final.cif`. */
  name: string;
  /** Lower-case hex digest the provider computed for the artifact bytes. */
  sha256: string;
  size?: number;
}

/** How the provider matched the input residues to the ones TMol built. */
export interface TmolIdentity {
  authority: string | null;
  verified: boolean;
  reason: string | null;
}

/** Whether the artifact may replace the caller's structure. */
export interface TmolWriteback {
  safe: boolean;
  reason: string | null;
  identity: string | null;
  notes: string[];
}

export interface TmolGroupScore {
  name: string;
  kind: string;
  residues: number;
  score: number;
}

export interface TmolResidueGradient extends TmolResidueRef {
  block: number;
  gradient: number;
}

export interface TmolJobResult {
  operation?: string;
  inputSha256?: string;
  /** Total energy in the reported score function (beta2016), when present. */
  totalScore: number | null;
  scoreFunction: string;
  terms: TmolScoreTerm[];
  /** Per-residue decomposition (the provider caps this at 1024 residues). */
  residues: TmolResidueScore[];
  pairs: TmolResiduePair[];
  artifacts: TmolArtifact[];
  identity?: TmolIdentity;
  /** Present for every edit; `safe === false` means the scene must not change. */
  writeback?: TmolWriteback;
  groups?: TmolGroupScore[];
  gradients?: TmolResidueGradient[];
  totalGradientNorm?: number | null;
  device?: string | null;
  tmolVersion?: string | null;
  torchVersion?: string | null;
  computeMs?: number | null;
}

export interface TmolJobStatus {
  jobId: string;
  state: TmolJobState;
  /** 0..1 when the provider reports progress. */
  progress: number | null;
  message: string | null;
  error: string | null;
  result: TmolJobResult | null;
}

export interface TmolJobOutcome {
  jobId: string;
  status: TmolJobStatus;
}

/** Hard limits of the provider; checked before a job is submitted. */
export const TMOL_MAX_ATOMS = 10_000;
/** Per-residue decomposition cap. */
export const TMOL_MAX_RESIDUE_ROWS = 1024;

export interface TmolRevision {
  /** 1-based display label source: `v1`, `v2`, … */
  index: number;
  label: string;
  operation: string;
  jobId: string | null;
  sha256: string;
  /** SHA-256 of `text` matched the digest the provider reported. */
  verified: boolean;
  text: string;
  format: 'pdb' | 'mmcif';
  createdAt: number;
}

export interface TmolRevisionHistory {
  objectId: string;
  objectName: string;
  entries: TmolRevision[];
  /** Index into `entries` of the revision currently displayed. */
  index: number;
  /** Next 1-based display number, so trimmed entries never renumber the rest. */
  nextIndex: number;
}

/** Per-residue scores of the last successful job for one object. */
export interface TmolScoreSnapshot {
  jobId?: string;
  objectId: string;
  /** Object revision the scores were computed for. */
  revision: number;
  scoreFunction: string;
  totalScore: number | null;
  residues: TmolResidueScore[];
}

export interface TmolJobProgress {
  action: TmolActionId;
  objectId: string;
  jobId: string | null;
  state: TmolJobState | 'idle';
  progress: number | null;
  message: string | null;
}
