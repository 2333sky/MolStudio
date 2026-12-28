/**
 * Interaction-profile defaults, sanitization, localStorage persistence and pure
 * patch computation — extracted from `src/stores/session.ts` with unchanged
 * behavior. Pure helpers only; viewer side effects stay in `StudioSession`.
 */
import {
  DEFAULT_FOCUS_INTERACTION_TYPES,
  normalizeFocusInteractionTypes,
} from '../../domain/constants';
import type { InteractionProfile, MousePreset } from '../../domain/types';

export const PROFILE_STORAGE_KEY = 'molstudio.profile';

export const DEFAULT_PROFILE: InteractionProfile = {
  mousePreset: 'modern',
  autoExpandDrawerOnCliUse: true,
  showGhostCommandEcho: true,
  // Opt-in: the CA magnet snap + sidechain X-ray peek replace the atom the user
  // actually points at, so a measurement pick is never the clicked atom.
  enableXRayMeasurePeek: false,
  focusInteractionTypes: [...DEFAULT_FOCUS_INTERACTION_TYPES],
};

export function defaultProfile(): InteractionProfile {
  return { ...DEFAULT_PROFILE, focusInteractionTypes: [...DEFAULT_PROFILE.focusInteractionTypes] };
}

export function sanitizeProfile(raw: unknown): InteractionProfile {
  const profile: InteractionProfile = defaultProfile();
  if (!raw || typeof raw !== 'object') return profile;
  const rec = raw as Record<string, unknown>;
  if (rec.mousePreset === 'modern' || rec.mousePreset === 'pymol') profile.mousePreset = rec.mousePreset;
  if (typeof rec.autoExpandDrawerOnCliUse === 'boolean') profile.autoExpandDrawerOnCliUse = rec.autoExpandDrawerOnCliUse;
  if (typeof rec.showGhostCommandEcho === 'boolean') profile.showGhostCommandEcho = rec.showGhostCommandEcho;
  if (typeof rec.enableXRayMeasurePeek === 'boolean') profile.enableXRayMeasurePeek = rec.enableXRayMeasurePeek;
  if (Array.isArray(rec.focusInteractionTypes)) {
    profile.focusInteractionTypes = normalizeFocusInteractionTypes(rec.focusInteractionTypes);
  }
  return profile;
}

export function loadStoredProfile(): InteractionProfile {
  try {
    if (typeof localStorage === 'undefined') return defaultProfile();
    const raw = localStorage.getItem(PROFILE_STORAGE_KEY);
    if (!raw) return defaultProfile();
    return sanitizeProfile(JSON.parse(raw));
  } catch {
    return defaultProfile();
  }
}

export function persistProfile(profile: InteractionProfile): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(PROFILE_STORAGE_KEY, JSON.stringify(profile));
    }
  } catch {
    // Persistence is best-effort.
  }
}

export interface ProfilePatchPlan {
  next: InteractionProfile;
  presetChanged: boolean;
  focusTypesChanged: boolean;
}

/** Pure merge of `patch` onto `current`; caller applies viewer/UI side effects. */
export function computeProfilePatch(
  current: InteractionProfile,
  patch: Partial<InteractionProfile>,
): ProfilePatchPlan {
  const next: InteractionProfile = {
    ...current,
    focusInteractionTypes: [...current.focusInteractionTypes],
  };
  let presetChanged = false;
  let focusTypesChanged = false;
  if (patch.mousePreset === 'modern' || patch.mousePreset === 'pymol') {
    if (next.mousePreset !== patch.mousePreset) presetChanged = true;
    next.mousePreset = patch.mousePreset as MousePreset;
  }
  if (typeof patch.autoExpandDrawerOnCliUse === 'boolean') {
    next.autoExpandDrawerOnCliUse = patch.autoExpandDrawerOnCliUse;
  }
  if (typeof patch.showGhostCommandEcho === 'boolean') {
    next.showGhostCommandEcho = patch.showGhostCommandEcho;
  }
  if (typeof patch.enableXRayMeasurePeek === 'boolean') {
    next.enableXRayMeasurePeek = patch.enableXRayMeasurePeek;
  }
  if (Array.isArray(patch.focusInteractionTypes)) {
    const normalized = normalizeFocusInteractionTypes(patch.focusInteractionTypes);
    if (
      normalized.length !== next.focusInteractionTypes.length ||
      normalized.some((t, i) => t !== next.focusInteractionTypes[i])
    ) {
      focusTypesChanged = true;
    }
    next.focusInteractionTypes = normalized;
  }
  return { next, presetChanged, focusTypesChanged };
}
