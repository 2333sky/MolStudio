/**
 * Typed contract of the MolBridge-compatible TMol backend.
 *
 * TMol (RosettaCommons/tmol) is a PyTorch Rosetta energy/packing engine and
 * cannot run in a browser, so this tool talks to a MolBridge REST service
 * (`/v1/*`). Everything the UI and the command layer exchange with that
 * service is described here; nothing in this folder invents results.
 *
 * The task shape mirrors MolBridge's scripting surface: a flat object with
 * `operation`, a `seed` on every task, an `output_format`, and a `pdb` that is
 * either structure text or a `{ job_id, artifact }` reference to an earlier
 * job's artifact.
 */

/** Operations MolBridge may advertise. Unknown strings are still accepted. */
export type TmolOperation =
  | 'tmol.score'
  | 'tmol.batch_score'
  | 'tmol.edit'
  | 'tmol.minimize'
  | 'tmol.relax';

/** The four actions the studio exposes (MolBridge's Score/Repack/Minimize/Mutate). */
export type TmolActionId = 'score' | 'repack' | 'minimize' | 'mutate';

export const TMOL_ACTIONS: readonly TmolActionId[] = ['score', 'repack', 'minimize', 'mutate'];

/** Actions that return new coordinates; everything else preserves the input. */
export const TMOL_EDIT_ACTIONS: readonly TmolActionId[] = ['repack', 'minimize', 'mutate'];

export function isTmolActionId(value: string): value is TmolActionId {
  return (TMOL_ACTIONS as readonly string[]).includes(value);
}

export function isTmolEditAction(value: TmolActionId): boolean {
  return (TMOL_EDIT_ACTIONS as readonly string[]).includes(value);
}

/** Typed settings shared by the panel and the command surface. */
export interface TmolSettings {
  /** Repack/edit shell radius in Å. */
  shell_angstrom?: number;
  /** Rotamer chi sampling iterations. */
  chi_iterations?: number;
  /** Deterministic run seed; every task carries one. */
  seed?: number;
  /** Minimization space. */
  space?: 'cartesian' | 'chi';
  /** Minimization / relax iteration cap. */
  max_iterations?: number;
}

export type TmolOutputFormat = 'pdb' | 'cif';

/** Structure input: inline text, or a reference to an earlier job's artifact. */
export type TmolStructureRef = string | { job_id: string; artifact: string };

/** One point substitution requested by `tmol mutate`. */
export interface TmolSubstitution {
  chain: string;
  resi: string;
  /** Three-letter residue name to build, e.g. `VAL`. */
  to: string;
}

/** Flat task posted to the backend. */
export interface TmolTask {
  operation: TmolOperation | string;
  seed: number;
  output_format: TmolOutputFormat;
  pdb: TmolStructureRef;
  substitutions?: TmolSubstitution[];
  [key: string]: unknown;
}

export interface TmolCapabilities {
  protocol?: string;
  version: string;
  operations: string[];
  platform: string;
  tmol_device: string;
}

/** Pre-flight report; `ok === false` blocks every `tmol.*` job. */
export interface TmolInspectReport {
  ok: boolean;
  blockers: string[];
  warnings: string[];
  atomCount: number;
  residueCount: number;
  chains: string[];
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
  /** Lower-case hex digest the backend computed for the artifact bytes. */
  sha256: string;
  size?: number;
}

export interface TmolJobResult {
  inputSha256?: string;
  /** Total energy in the reported score function (beta2016), when present. */
  totalScore: number | null;
  scoreFunction: string;
  terms: TmolScoreTerm[];
  /** Per-residue decomposition (backends cap this at 1024 residues). */
  residues: TmolResidueScore[];
  pairs: TmolResiduePair[];
  artifacts: TmolArtifact[];
}

export interface TmolJobStatus {
  jobId: string;
  state: TmolJobState;
  /** 0..1 when the backend reports progress. */
  progress: number | null;
  message: string | null;
  error: string | null;
  result: TmolJobResult | null;
}

export interface TmolJobOutcome {
  jobId: string;
  status: TmolJobStatus;
}

/** Hard limits of the reference backend; checked before a job is submitted. */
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
  /** SHA-256 of `text` matched the digest the backend reported. */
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
