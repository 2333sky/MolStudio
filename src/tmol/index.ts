/**
 * Public surface of the TMol tool.
 *
 * The panel, the command handler and the tests import the individual modules;
 * this barrel exists for documentation and for callers that only need the
 * client.
 */

export * from './types';
export {
  LONG_POLL_MARGIN_MS,
  TmolClient,
  TmolBlockedError,
  TmolCancelUnconfirmedError,
  TmolCancelledError,
  TmolError,
  TmolHttpError,
  TmolIntegrityError,
  TmolJobError,
  TmolStaleRevisionError,
  TmolUncertainSubmitError,
  getTmolFetch,
  parseCapabilities,
  parseInspect,
  parseJobStatus,
  setTmolFetch,
  type TmolClientOptions,
  type TmolExecuteOptions,
  type TmolFetch,
  type TmolRequestInit,
  type TmolResponseLike,
} from './client';
export { digestsMatch, normalizeDigest, sha256Hex } from './sha256';
export { normalizeBackendUrl, readStoredBackendUrl, writeStoredBackendUrl } from './backend';
export {
  ACTION_LABEL,
  ACTION_OPERATION,
  DEFAULT_TMOL_SEED,
  buildTmolTask,
  normalizeResidueName,
  parseResidueRef,
  parseSubstitution,
  parseSubstitutions,
  readTmolParams,
  splitTmolArgs,
  type TmolParamValues,
} from './params';
export { tmolCommandLine, type TmolCommandLineInput } from './command';
export { toPdbText } from './pdbText';
export {
  TMOL_COLOR_NEGATIVE,
  TMOL_COLOR_NEUTRAL,
  TMOL_COLOR_POSITIVE,
  buildResidueColorMap,
  residueColorKey,
  scoreColor,
  symmetricRange,
} from './colors';
export {
  TMOL_HISTORY_LIMIT,
  appendRevision,
  canRedo,
  canUndo,
  createHistory,
  currentRevision,
  stepHistory,
  verifyRevision,
  type NewRevisionInput,
} from './revisions';
export { cancelActiveTmolJob, hasActiveTmolJob, registerTmolJobCancel } from './jobs';
export { resetTmolStore, useTmolStore, type TmolMutationDraft, type TmolState } from './store';
export { TMOL_EXTENSION_ID, registerTmolRailExtension } from './register';
