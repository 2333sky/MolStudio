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

/** Operations a `tmol.batch` job may run on each of its inputs. */
export type TmolBatchOperation = Exclude<TmolOperation, 'tmol.batch'>;

export interface TmolBatchInput {
  structure: string;
  input_format: TmolInputFormat;
}

/**
 * One batch job: the same operation and parameters applied to every input.
 * Inputs are reported one by one, and identical structures are computed once.
 */
export interface TmolBatchTask {
  operation: 'tmol.batch';
  batch_operation: TmolBatchOperation;
  seed: number;
  output_format: TmolOutputFormat;
  inputs: TmolBatchInput[];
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
  /** Resident workers the provider reports, when it reports them. */
  workers?: TmolWorkerInfo[];
  /** Per-component runtime policy and energy coverage advertised by `/v1/capabilities`. */
  componentSupport?: Record<string, TmolComponentSupport>;
}

export interface TmolComponentSupport {
  status: string;
  supportedOperations: string[];
  batchSupported: boolean | null;
  scope: string | null;
  reason: string | null;
  energyTerms: string | null;
}

/** One resident native worker as the provider describes it. */
export interface TmolWorkerInfo {
  device: string;
  pid: number | null;
  processed: number | null;
  busy: boolean | null;
  cudaRuntime: string | null;
  gpu: string | null;
  /** What the warm-up did before the worker announced itself. */
  warmup: TmolWarmup | null;
}

export interface TmolWarmup {
  ok: boolean;
  error: string | null;
  ms: number | null;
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
  /** Insertion code the provider read; `''` when the residue carries none. */
  insCode?: string;
  /** Author / label identifiers the provider read; absent when it sent none. */
  authChain?: string;
  authSeq?: number;
  labelChain?: string;
  labelSeq?: number;
  chemCompId?: string;
  componentKind?: string;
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

/** One kept residue pair of the sparse matrix, addressed by block index. */
export interface TmolPairMatrixEntry {
  /** Block index of the first residue (`residues[a]`). */
  a: number;
  /** Block index of the second residue (`residues[b]`). */
  b: number;
  value: number;
}

/**
 * Sparse residue-pair contributions. `sumIntra + sumPairs` is the whole-pose
 * score; `sumKept` is the part of `sumPairs` the kept entries carry, and
 * `truncated` says whether pairs above `threshold` were dropped.
 */
export interface TmolPairMatrix {
  size: number;
  threshold: number;
  kept: number;
  total: number;
  truncated: boolean;
  sumKept: number;
  sumPairs: number;
  sumIntra: number;
  entries: TmolPairMatrixEntry[];
}

/** Best energy so far per closure evaluation of one minimization run. */
export interface TmolConvergenceRun {
  index: number;
  iterations: number;
  evaluations: number;
  /** `[evaluation, best energy]`, downsampled by the provider. */
  points: [number, number][];
}

export interface TmolConvergence {
  kind: string;
  runs: TmolConvergenceRun[];
  truncated: boolean;
}

export interface TmolJobResult {
  operation?: string;
  inputSha256?: string;
  inputFormat?: string;
  seed?: number | null;
  /** Total energy in the reported score function (beta2016), when present. */
  totalScore: number | null;
  scoreFunction: string;
  terms: TmolScoreTerm[];
  /** Per-residue decomposition (the provider caps this at 1024 residues). */
  residues: TmolResidueScore[];
  pairs: TmolResiduePair[];
  artifacts: TmolArtifact[];
  /**
   * The accepted request parameters the provider echoed, by name and at the
   * value it used (a parameter the caller left out arrives at its default).
   * Every key the provider reported is kept, so a comparison can fingerprint
   * the whole set instead of a subset of what one side happened to send.
   */
  parameters?: Record<string, unknown>;
  identity?: TmolIdentity;
  /** Present for every edit; `safe === false` means the scene must not change. */
  writeback?: TmolWriteback;
  groups?: TmolGroupScore[];
  gradients?: TmolResidueGradient[];
  totalGradientNorm?: number | null;
  pairMatrix?: TmolPairMatrix;
  convergence?: TmolConvergence;
  device?: string | null;
  tmolVersion?: string | null;
  torchVersion?: string | null;
  computeMs?: number | null;
  /** Time the provider spent reading the structure, apart from the engine. */
  parseMs?: number | null;
  /** Resident-set peak of the worker process that ran the job. */
  peakRssBytes?: number | null;
  /** CUDA allocator peak, when the job ran on a GPU. */
  peakAllocatedBytes?: number | null;
  /** Scope label for heterogeneous mapped-pose scores; absent on pure protein runs. */
  scoreScope?: string;
  energyCoverage?: TmolEnergyCoverage;
  scoreCaveat?: string;
}

export interface TmolEnergyCoverage {
  componentKinds?: string[];
  instanceCounts?: Record<string, number>;
  nonzeroTerms?: string[];
  naTorsion?: number;
  naTorsionWell?: number;
  metalCoordination?: number;
  solventIncluded?: boolean;
  note?: string;
}

/** One input of a `tmol.batch` job, reported on its own. */
export interface TmolBatchEntry {
  index: number;
  ok: boolean;
  error: string | null;
  result: TmolJobResult | null;
}

export interface TmolBatchResult {
  batchOperation: string;
  seed: number | null;
  device: string | null;
  tmolVersion: string | null;
  torchVersion: string | null;
  inputsSha256: string[];
  succeeded: number;
  failed: number;
  /** Inputs whose structure and format matched an earlier one in the batch. */
  duplicates: number;
  results: TmolBatchEntry[];
}

export interface TmolJobStatus {
  jobId: string;
  state: TmolJobState;
  /** 0..1 when the provider reports progress. */
  progress: number | null;
  message: string | null;
  error: string | null;
  result: TmolJobResult | null;
  /** Present when the job was a `tmol.batch`. */
  batch?: TmolBatchResult;
}

export interface TmolJobOutcome {
  jobId: string;
  status: TmolJobStatus;
}

/** One row of the provider's paginated job history. */
export interface TmolJobSummary {
  jobId: string;
  state: TmolJobState;
  operation: string | null;
  created: number | null;
  finished: number | null;
  attempts: number | null;
  device: string | null;
  cacheHit: boolean;
  error: string | null;
}

export interface TmolJobPage {
  total: number;
  limit: number;
  offset: number;
  jobs: TmolJobSummary[];
}

/** Hard limits of the provider; checked before a job is submitted. */
export const TMOL_MAX_ATOMS = 10_000;
/** Per-residue decomposition cap. */
export const TMOL_MAX_RESIDUE_ROWS = 1024;

export interface TmolRevision {
  /** 1-based display label source: `v1`, `v2`, … */
  index: number;
  /** Revision this one was computed from; null for the input. */
  parent: number | null;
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

/**
 * Revision tree of one object. Every edit hangs off the revision it was
 * computed from, so an edit made on an older revision becomes a branch instead
 * of deleting the revisions that followed it.
 */
export interface TmolRevisionHistory {
  objectId: string;
  objectName: string;
  entries: TmolRevision[];
  /** Index into `entries` of the revision currently displayed. */
  index: number;
  /** Next 1-based display number, so trimmed entries never renumber the rest. */
  nextIndex: number;
  /** Child each revision continues into on redo; the newest child otherwise. */
  path: Record<number, number>;
}

/** Per-residue scores of the last successful job for one object. */
export interface TmolScoreSnapshot {
  jobId?: string;
  objectId: string;
  /** Object revision the scores were computed for. */
  revision: number;
  /** Revision of the TMol history the result belongs to; null when unknown. */
  revisionIndex?: number | null;
  scoreFunction: string;
  totalScore: number | null;
  residues: TmolResidueScore[];
  /** The whole result the snapshot was taken from, for the analysis views. */
  result?: TmolJobResult;
}

/**
 * How strictly two results may be compared. `exploratory` keeps a pair whose
 * two sides differ in device, seed, version, verified correspondence or
 * numbering authority and shows every difference. `controlled` is only
 * reported when both sides report the same complete provenance, the same
 * accepted parameters and the same residues under the same numbering; when any
 * of that is missing or different the comparison is downgraded to
 * `exploratory` and refused, with every shortfall as a reason.
 */
export type TmolComparisonMode = 'exploratory' | 'controlled';

/** What the second viewport compares against the revision on display. */
export interface TmolCompareRequest {
  objectId: string;
  /** Revision compared with the one currently displayed. */
  revision: number;
  /** Fixed symmetric colour scale; null derives one scale from the deltas. */
  range: number | null;
  /** Exploratory (the default) or controlled comparison. */
  mode?: TmolComparisonMode;
}

export interface TmolJobProgress {
  action: TmolActionId;
  objectId: string;
  jobId: string | null;
  state: TmolJobState | 'idle';
  progress: number | null;
  message: string | null;
}
