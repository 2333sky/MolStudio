import type { AtomRecord, AtomSelection } from '../domain/atoms';
import type { DomainObject, DomainState } from '../domain/state';
import { atomIdentity, transformSourceCoordinates } from '../domain/sourceTransform';
import {
  addResult,
  findObject,
  makeOverlay,
  makeResult,
  markStructureChanged,
} from '../domain/state';
import type { RigidTransform } from '../domain/rigid';
import {
  applyTransformToAtoms,
  composeTransforms,
  identityTransform,
  invertTransform,
  transformPoint,
} from '../domain/rigid';
import {
  fitPairsFromDomain,
  matchSequencePairs,
  matrixToArray,
  resolveExplicitPairs,
  type DomainAtomPair,
  type SuperposeMetadata,
} from '../domain/superpose';
import type { SuperposeOutcome, SuperposeParams, SuperposePreview } from '../domain/types';
import { createSelectionEvalContext, evaluateSelectionText } from '../selection/evaluate';

/** Pretty atom label shared by results rows (mirrors commands/helpers formatAtomRef). */
function atomRef(atom: AtomRecord): string {
  return `${atom.chain || '-'}:${atom.resn}${atom.resi}:${atom.name}`;
}

export interface SuperposePlan extends SuperposePreview {
  pairs?: DomainAtomPair[];
  fit?: RigidTransform;
}

function selectionKeysFor(state: DomainState, objectId: string, expression: string): string[] {
  const sel = evaluateSelectionText(expression, createSelectionEvalContext(state));
  const obj = findObject(state, objectId);
  const keys = sel.get(objectId);
  if (!obj || !keys) return [];
  return [...keys].filter((key) => obj.byKey.has(key));
}

const EMPTY_PREVIEW = {
  pairCount: 0,
  rejected: 0,
  rmsdBefore: 0,
  rmsdAfter: 0,
  alignedResidues: 0,
  matchedPairs: [] as { mobileKey: string; referenceKey: string }[],
};

/**
 * Verify that the mobile structure's stored source text can be rewritten with
 * `transform` before any state mutation. The viewer reloads transformed source
 * text after Superpose, so a structure whose source cannot be rewritten
 * (unsupported format, malformed rows, or multi-model row mismatch) must be
 * rejected up front instead of diverging the viewer from the domain atoms.
 */
export function superposeRewriteError(mobile: DomainObject, transform: RigidTransform): string | null {
  try {
    transformSourceCoordinates(
      mobile.format,
      mobile.sourceText,
      transform,
      mobile.atoms.length,
      mobile.atoms.map(atomIdentity),
    );
    return null;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return `Superpose cannot rewrite structure '${mobile.name}': ${reason}`;
  }
}

/** Pure planning step: validates inputs, matches pairs and fits a rigid transform without mutating state. */
export function buildSuperposePlan(state: DomainState, params: SuperposeParams): SuperposePlan {
  if (params.method !== 'sequence' && params.method !== 'explicit') {
    return { ok: false, error: `Unknown superpose method '${String(params.method)}'; use sequence or explicit.`, ...EMPTY_PREVIEW };
  }
  if (params.fitAtoms !== 'backbone' && params.fitAtoms !== 'ca') {
    return { ok: false, error: `Unknown superpose fit atom mode '${String(params.fitAtoms)}'; use backbone or ca.`, ...EMPTY_PREVIEW };
  }
  const mobile = findObject(state, params.mobileId);
  if (!mobile) return { ok: false, error: `Mobile structure '${params.mobileId}' was not found.`, ...EMPTY_PREVIEW };
  const reference = findObject(state, params.referenceId);
  if (!reference) return { ok: false, error: `Reference structure '${params.referenceId}' was not found.`, ...EMPTY_PREVIEW };
  if (mobile.id === reference.id) {
    return { ok: false, error: 'Superpose needs two different structures (mobile and reference).', ...EMPTY_PREVIEW };
  }
  if (mobile.atoms.length === 0 || reference.atoms.length === 0) {
    return { ok: false, error: 'Superpose needs structures with atoms.', ...EMPTY_PREVIEW };
  }
  const structuralPrecheck = superposeRewriteError(mobile, identityTransform());
  if (structuralPrecheck) {
    return { ok: false, error: structuralPrecheck, ...EMPTY_PREVIEW };
  }
  try {
    let pairs: DomainAtomPair[];
    let rejected = 0;
    let alignedResidues = 0;
    let chainPair: [string, string] | undefined;
    const warnings: string[] = [];
    if (params.method === 'sequence') {
      const matched = matchSequencePairs(mobile, reference, params.fitAtoms);
      pairs = matched.pairs;
      rejected = matched.rejected;
      alignedResidues = matched.alignedResidues;
      chainPair = matched.chainPair;
      if (matched.ambiguousChainPairs && matched.ambiguousChainPairs.length > 1) {
        const options = matched.ambiguousChainPairs.map(([m, r]) => `${m}→${r}`).join(', ');
        warnings.push(
          `Sequence matching found ${matched.ambiguousChainPairs.length} equally scoring chain pairs (${options}); picked ${matched.chainPair?.join('→')} deterministically. Use explicit atom pairs to disambiguate.`,
        );
      }
    } else {
      const entries = params.explicitPairs ?? [];
      if (entries.length === 0) {
        throw new Error('Explicit superpose needs at least 3 atom pairs: <mobile atom selection>, <reference atom selection>.');
      }
      const resolved = entries.map((entry) => ({
        mobileKeys: selectionKeysFor(state, mobile.id, entry.mobile),
        referenceKeys: selectionKeysFor(state, reference.id, entry.reference),
      }));
      const explicit = resolveExplicitPairs(mobile, reference, resolved);
      pairs = explicit.pairs;
      rejected = explicit.rejected;
      alignedResidues = pairs.length;
    }
    const fitted = fitPairsFromDomain(mobile, reference, pairs);
    const cumulative = composeTransforms(mobile.superpose?.transform ?? identityTransform(), fitted.fit);
    const transformPrecheck = superposeRewriteError(mobile, cumulative);
    if (transformPrecheck) {
      return { ok: false, error: transformPrecheck, ...EMPTY_PREVIEW };
    }
    return {
      ok: true,
      pairCount: pairs.length,
      rejected,
      rmsdBefore: fitted.rmsdBefore,
      rmsdAfter: fitted.rmsdAfter,
      alignedResidues,
      ...(chainPair ? { chainPair } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
      matchedPairs: pairs.map((pair) => ({ mobileKey: pair.mobileKey, referenceKey: pair.referenceKey })),
      transform: {
        rotation: matrixToArray(fitted.fit.rotation),
        translation: [...fitted.fit.translation] as [number, number, number],
      },
      pairs,
      fit: fitted.fit,
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      ...EMPTY_PREVIEW,
    };
  }
}

/** Strip internal planning fields for the public preview shape. */
export function previewFromPlan(plan: SuperposePlan): SuperposePreview {
  const { pairs: _pairs, fit: _fit, ...preview } = plan;
  return preview;
}

/**
 * Apply a superpose fit to `state` in place: transform mobile coordinates,
 * record cumulative transform metadata, append a provenance-rich result and
 * a superpose overlay. Returns `{ok:false}` without mutating when planning fails.
 */
export function applySuperposeToState(
  state: DomainState,
  params: SuperposeParams,
  plan: SuperposePlan = buildSuperposePlan(state, params),
): SuperposeOutcome {
  const preview = previewFromPlan(plan);
  if (!plan.ok || !plan.pairs || !plan.fit) return preview;
  const pairs = plan.pairs;
  const fit = plan.fit;
  const mobile = findObject(state, params.mobileId)!;
  const reference = findObject(state, params.referenceId)!;
  const rows: { values: Record<string, string | number>; members: AtomSelection }[] = [];
  const mobileMembers = new Set<string>();
  const referenceMembers = new Set<string>();
  for (const pair of pairs) {
    const m = mobile.byKey.get(pair.mobileKey);
    const r = reference.byKey.get(pair.referenceKey);
    if (!m || !r) throw new Error('Superpose pairs reference a missing atom.');
    const before = Math.hypot(m.x - r.x, m.y - r.y, m.z - r.z);
    const moved = transformPoint(fit, [m.x, m.y, m.z]);
    const after = Math.hypot(moved[0] - r.x, moved[1] - r.y, moved[2] - r.z);
    rows.push({
      values: {
        mobile: atomRef(m),
        reference: atomRef(r),
        distanceBefore: Math.round(before * 1000) / 1000,
        distanceAfter: Math.round(after * 1000) / 1000,
      },
      members: new Map<string, Set<string>>([
        [mobile.id, new Set([m.key])],
        [reference.id, new Set([r.key])],
      ]),
    });
    mobileMembers.add(m.key);
    referenceMembers.add(r.key);
  }
  // Apply the fit to every atom of the mobile structure (copy-on-write so
  // undo snapshots keep the pre-fit array), keeping atoms and byKey in sync.
  mobile.atoms = applyTransformToAtoms(mobile.atoms, fit);
  mobile.byKey = new Map(mobile.atoms.map((atom) => [atom.key, atom]));
  const previous: RigidTransform = mobile.superpose?.transform ?? identityTransform();
  const cumulative = composeTransforms(previous, fit);
  const metadata: SuperposeMetadata = {
    transform: cumulative,
    algorithm: params.method === 'sequence' ? 'horn-kabsch+sequence' : 'horn-kabsch+explicit',
    algorithmVersion: '1.0.0',
    method: params.method,
    fitAtoms: params.fitAtoms,
    referenceId: reference.id,
    referenceName: reference.name,
    pairCount: pairs.length,
    rmsdBefore: preview.rmsdBefore,
    rmsdAfter: preview.rmsdAfter,
    alignedResidues: preview.alignedResidues,
    ...(preview.chainPair ? { chainPair: preview.chainPair } : {}),
  };
  mobile.superpose = metadata;
  markStructureChanged(state, mobile.id);
  const result = makeResult(state, {
    tool: 'superpose',
    title: `Superpose ${mobile.name} → ${reference.name}`,
    subtitle: `Rigid fit over ${pairs.length} atom pairs (${params.fitAtoms}); RMSD ${preview.rmsdBefore.toFixed(3)} → ${preview.rmsdAfter.toFixed(3)} Å`,
    columns: [
      { key: 'mobile', label: 'Mobile atom', align: 'left' },
      { key: 'reference', label: 'Reference atom', align: 'left' },
      { key: 'distanceBefore', label: 'Before (Å)', align: 'right' },
      { key: 'distanceAfter', label: 'After (Å)', align: 'right' },
    ],
    rows,
    warnings: [
      'Rigid fit uses Horn quaternion least squares on the listed atom pairs; it is not PyMOL super/cealign equivalence.',
      ...(preview.warnings ?? []),
    ],
    parameters: {
      method: params.method,
      fitAtoms: params.fitAtoms,
      referenceId: reference.id,
      referenceName: reference.name,
      pairCount: pairs.length,
      rejectedPairs: preview.rejected,
      alignedResidues: preview.alignedResidues,
      chainPair: preview.chainPair ? preview.chainPair.join('→') : '',
      rmsdBefore: preview.rmsdBefore,
      rmsdAfter: preview.rmsdAfter,
      rmsdDefinition: 'sqrt(mean(||R*p_i+t - q_i||^2)) over listed pairs, Å',
      transformRotation: JSON.stringify(matrixToArray(fit.rotation)),
      transformTranslation: JSON.stringify(fit.translation),
      cumulativeRotation: JSON.stringify(metadata.transform.rotation),
      cumulativeTranslation: JSON.stringify(metadata.transform.translation),
      transformConvention: "p' = R*p + t (column vectors)",
    },
    units: ['Å'],
    algorithm: metadata.algorithm,
    algorithmVersion: '1.0.0',
    inputObjectIds: [mobile.id, reference.id],
  });
  addResult(state, result);
  const members: AtomSelection = new Map<string, Set<string>>();
  if (mobileMembers.size) members.set(mobile.id, mobileMembers);
  if (referenceMembers.size) members.set(reference.id, referenceMembers);
  const overlay = makeOverlay(state, {
    label: `Superpose pairs (${pairs.length})`,
    kind: 'superpose',
    resultId: result.id,
    members,
    color: '#6d28d9',
  });
  return { ...preview, resultId: result.id, overlayId: overlay.id };
}

/** Apply the inverse of the cumulative superpose transform, restoring source coordinates. */
export function restoreObjectCoordinates(state: DomainState, objectId: string): string {
  const obj = findObject(state, objectId);
  if (!obj) throw new Error(`Structure '${objectId}' was not found.`);
  if (!obj.superpose) throw new Error(`Structure '${obj.name}' has no superposed coordinates to restore.`);
  obj.atoms = applyTransformToAtoms(obj.atoms, invertTransform(obj.superpose.transform));
  obj.byKey = new Map(obj.atoms.map((atom) => [atom.key, atom]));
  delete obj.superpose;
  markStructureChanged(state, obj.id);
  return obj.name;
}
