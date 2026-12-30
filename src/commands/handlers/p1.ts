import type { CommandContext, CommandHandler, CommandRunResult } from '../context';
import { argText, parseFiniteNumber, requireNonEmptyTarget, resolveTarget } from '../helpers';
import { clipCommandLine, clippingEquals, normalizeClipping } from '../../domain/clipping';
import type { ClippingSettings, RepKind } from '../../domain/types';
import { DEFAULT_STICK_RADIUS, REP_COLOR_SETTINGS } from '../../domain/constants';
import { ensureRepColors, findObject, findObjectByName, resolveColorHex } from '../../domain/state';
import { applySuperposeToState } from '../../tools/superposeRun';
import {
  applySceneToState,
  findSceneByName,
  requireSceneByName,
  snapshotScene,
} from '../../tools/scenesRun';
import { cloneCameraSnapshot, type CameraSnapshot } from '../../domain/scenes';
import { syncGraphicsWithViewSettings } from '../../domain/graphicsSettings';

/** Whitelisted PyMOL settings accepted by `set` / `unset`. Anything else is rejected. */
export const P1_SETTINGS = ['stick_radius', 'orthoscopic', 'bg_rgb'] as const;
export type P1SettingKey = (typeof P1_SETTINGS)[number];

/** PyMOL `<rep>_color` setting name → representation kind (atom-level scope). */
const REP_KIND_BY_SETTING = new Map<string, RepKind>(
  (Object.entries(REP_COLOR_SETTINGS) as [RepKind, string][]).map(([kind, setting]) => [setting, kind]),
);

function guardArgs(args: string[], min: number, max: number, usage: string): void {
  if (args.length < min || args.length > max) throw new Error(`Usage: ${usage}`);
}

function parseBooleanSetting(raw: string, key: string): boolean {
  const value = argText(raw).toLowerCase();
  if (['on', 'true', 'yes', '1'].includes(value)) return true;
  if (['off', 'false', 'no', '0'].includes(value)) return false;
  throw new Error(`${key}: expected on/off, true/false, yes/no or 1/0 (got '${argText(raw)}').`);
}

function parseRgbSetting(raw: string): string {
  const text = argText(raw).trim();
  if (!text.startsWith('[') || !text.endsWith(']')) {
    throw new Error(`bg_rgb: expected [r, g, b] with three components in 0..1, got '${text}'.`);
  }
  const parts = text
    .slice(1, -1)
    .split(',')
    .map((part) => part.trim());
  if (parts.length !== 3 || parts.some((part) => part === '')) {
    throw new Error(`bg_rgb: expected [r, g, b] with three components in 0..1, got '${text}'.`);
  }
  const channels = parts.map((part) => {
    if (!/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(part)) {
      throw new Error(`bg_rgb: '${part}' is not a number; expected three components in 0..1.`);
    }
    const value = Number(part);
    if (!Number.isFinite(value) || value < 0 || value > 1) {
      throw new Error(`bg_rgb: component ${part} is outside 0..1.`);
    }
    return value;
  });
  return `#${channels
    .map((value) => Math.round(value * 255).toString(16).padStart(2, '0'))
    .join('')}`;
}

function settingError(key: string): never {
  throw new Error(
    `Unsupported setting '${key}'. This build implements: ${P1_SETTINGS.join(', ')} (global scope) and ${[...REP_KIND_BY_SETTING.keys()].join(', ')} (atom-level, optional selection).`,
  );
}

/**
 * Apply a whitelisted setting. Returns true when state changed.
 * Used by both `set` and `unset` (with the documented default for unset).
 */
function mutateSetting(ctx: CommandContext, rawKey: string, rawValue: string): { changed: boolean; detail: string } {
  const key = argText(rawKey).toLowerCase() as P1SettingKey;
  if (!(P1_SETTINGS as readonly string[]).includes(key)) settingError(argText(rawKey));
  const state = ctx.state;
  if (key === 'stick_radius') {
    const value = parseFiniteNumber(rawValue, 'stick_radius');
    if (value < 0.02 || value > 3) throw new Error(`stick_radius: must be between 0.02 and 3.0 Å (got ${value}).`);
    const changed = state.stickRadius !== value;
    if (changed) state.stickRadius = value;
    return { changed, detail: `stick_radius = ${value} Å` };
  }
  if (key === 'orthoscopic') {
    const ortho = parseBooleanSetting(rawValue, 'orthoscopic');
    const mode = ortho ? 'orthographic' : 'perspective';
    const changed = state.cameraMode !== mode;
    if (changed) state.cameraMode = mode;
    state.graphics = syncGraphicsWithViewSettings(state.graphics, state.lighting.background, mode);
    return { changed, detail: `orthoscopic = ${ortho ? 'on' : 'off'} (camera ${mode})` };
  }
  const hex = parseRgbSetting(rawValue);
  const changed = state.lighting.background !== hex;
  if (changed) state.lighting.background = hex;
  state.graphics = syncGraphicsWithViewSettings(state.graphics, hex, state.cameraMode);
  return { changed, detail: `bg_rgb = [${hex}]` };
}

/**
 * PyMOL atom-level `<rep>_color` setting: the representation ignores the atom
 * color on those atoms. `rawValue === null` means "follow the atom color"
 * (`unset <rep>_color` / `set <rep>_color, -1`).
 */
function mutateRepColor(
  ctx: CommandContext,
  kind: RepKind,
  rawValue: string | null,
  selectionArg: string | undefined,
): { changed: boolean; atoms: number; detail: string } {
  const setting = REP_COLOR_SETTINGS[kind];
  const state = ctx.state;
  const target = resolveTarget(ctx, selectionArg);
  requireNonEmptyTarget(ctx, target, setting);
  let hex: string | null = null;
  if (rawValue !== null) {
    hex = resolveColorHex(rawValue, state.customColors);
    if (!hex) {
      throw new Error(
        `${setting}: unknown color '${rawValue}'. Use a palette name, #rrggbb, or -1 to follow atom colors.`,
      );
    }
  }
  let changed = 0;
  let atoms = 0;
  for (const [objId, keys] of target.selection) {
    const obj = findObject(state, objId);
    if (!obj) continue;
    let map = state.repColors.get(objId)?.get(kind);
    for (const key of keys) {
      if (!obj.byKey.has(key)) continue;
      atoms++;
      if (hex === null) {
        if (map?.delete(key)) changed++;
        continue;
      }
      if (map?.get(key) === hex) continue;
      if (!map) map = ensureRepColors(state, objId, kind);
      // Re-insert so the newest assignment is last: overpaint layers are
      // applied in map order and later layers win.
      map.delete(key);
      map.set(key, hex);
      changed++;
    }
    if (map && map.size === 0) {
      const byKind = state.repColors.get(objId);
      byKind?.delete(kind);
      if (byKind && byKind.size === 0) state.repColors.delete(objId);
    }
  }
  const detail =
    hex === null
      ? `${setting} = -1 (follow atom colors)`
      : `${setting} = ${rawValue?.toLowerCase()} (${hex})`;
  return { changed: changed > 0, atoms, detail };
}

export const setHandler: CommandHandler = (ctx, args): CommandRunResult => {
  if (args.length < 2 || args.length > 3) {
    throw new Error(
      `Usage: set <${P1_SETTINGS.join('|')}>, <value> | set <${[...REP_KIND_BY_SETTING.keys()].join('|')}>, <color|-1>[, <selection>]`,
    );
  }
  const key = argText(args[0]).toLowerCase();
  const repKind = REP_KIND_BY_SETTING.get(key);
  if (repKind) {
    const rawValue = argText(args[1]);
    if (!rawValue) throw new Error(`Usage: set ${key}, <color|-1>[, <selection>]`);
    const selectionArg = args.length === 3 ? argText(args[2]) : undefined;
    if (args.length === 3 && !selectionArg) {
      throw new Error(`Usage: set ${key}, <color|-1>[, <selection>]`);
    }
    // PyMOL: -1 means "follow the atom color" for this representation.
    const outcome = mutateRepColor(ctx, repKind, rawValue === '-1' ? null : rawValue, selectionArg);
    if (outcome.changed) ctx.markChanged();
    return {
      status: outcome.changed ? 'ok' : 'noop',
      message: outcome.changed
        ? `Set ${outcome.detail} on ${outcome.atoms} atoms.`
        : `No change: ${outcome.detail} already applies to ${outcome.atoms} atoms.`,
    };
  }
  if (args.length !== 2) {
    throw new Error(`Usage: set <${P1_SETTINGS.join('|')}>, <value> (global scope).`);
  }
  const outcome = mutateSetting(ctx, args[0], args[1]);
  if (outcome.changed) ctx.markChanged();
  return {
    status: outcome.changed ? 'ok' : 'noop',
    message: outcome.changed ? `Set ${outcome.detail}.` : `Already ${outcome.detail}.`,
  };
};

const SETTING_DEFAULTS: Record<P1SettingKey, string> = {
  stick_radius: String(DEFAULT_STICK_RADIUS),
  orthoscopic: 'off',
  bg_rgb: '[1, 1, 1]',
};

export const unsetHandler: CommandHandler = (ctx, args): CommandRunResult => {
  if (args.length < 1 || args.length > 2) {
    throw new Error(
      `Usage: unset <${P1_SETTINGS.join('|')}> | unset <${[...REP_KIND_BY_SETTING.keys()].join('|')}>[, <selection>]`,
    );
  }
  const key = argText(args[0]).toLowerCase() as P1SettingKey;
  const repKind = REP_KIND_BY_SETTING.get(key);
  if (repKind) {
    const selectionArg = args.length === 2 ? argText(args[1]) : undefined;
    if (args.length === 2 && !selectionArg) {
      throw new Error(`Usage: unset ${key}[, <selection>]`);
    }
    const outcome = mutateRepColor(ctx, repKind, null, selectionArg);
    if (outcome.changed) ctx.markChanged();
    return {
      status: outcome.changed ? 'ok' : 'noop',
      message: outcome.changed
        ? `Reset ${REP_COLOR_SETTINGS[repKind]} on ${outcome.atoms} atoms; those representations follow atom colors again.`
        : `No change: ${REP_COLOR_SETTINGS[repKind]} already follows atom colors.`,
    };
  }
  if (args.length !== 1) {
    throw new Error(`Usage: unset <${P1_SETTINGS.join('|')}> (global scope).`);
  }
  if (!(P1_SETTINGS as readonly string[]).includes(key)) settingError(argText(args[0]));
  const outcome = mutateSetting(ctx, key, SETTING_DEFAULTS[key]);
  if (outcome.changed) ctx.markChanged();
  return {
    status: outcome.changed ? 'ok' : 'noop',
    message: outcome.changed ? `Reset ${outcome.detail}.` : `Already at default: ${outcome.detail}.`,
  };
};

function parseDistance(raw: string, what: string): number {
  return parseFiniteNumber(raw, what);
}

export const clipHandler: CommandHandler = (ctx, args): CommandRunResult => {
  const state = ctx.state;
  if (args.length === 0) {
    throw new Error('Usage: clip off | clip near|far, <distance> | clip slab|planes, <near>, <far>');
  }
  const action = argText(args[0]).toLowerCase();
  let next: ClippingSettings;
  if (action === 'off') {
    if (args.length !== 1) throw new Error('Usage: clip off');
    next = normalizeClipping({
      enabled: false,
      mode: state.clipping.mode,
      near: state.clipping.near,
      far: state.clipping.far,
      nearActive: false,
      farActive: false,
    });
  } else if (action === 'near' || action === 'far') {
    if (args.length !== 2) throw new Error(`Usage: clip ${action}, <distance>`);
    const value = parseDistance(args[1], `clip ${action}`);
    if (action === 'near' && (value < 0.1 || value > 500)) {
      throw new Error(`clip near: distance must be between 0.1 and 500 Å (got ${value}).`);
    }
    if (action === 'far' && (value < 0 || value > 1000)) {
      throw new Error(`clip far: distance must be between 0 and 1000 Å (got ${value}).`);
    }
    const current = state.clipping;
    next =
      action === 'near'
        ? normalizeClipping({ enabled: true, mode: 'near', near: value, far: current.far, nearActive: true, farActive: false })
        : normalizeClipping({ enabled: true, mode: 'far', near: current.near, far: value, nearActive: false, farActive: true });
  } else if (action === 'slab') {
    if (args.length !== 3) throw new Error('Usage: clip slab, <near>, <far>');
    const near = parseDistance(args[1], 'clip near');
    const far = parseDistance(args[2], 'clip far');
    if (near < 0.1 || near > 500) throw new Error(`clip slab: near must be between 0.1 and 500 Å (got ${near}).`);
    if (far < near || far > 1000) {
      throw new Error(`clip slab: far must satisfy near ≤ far ≤ 1000 Å (got near ${near}, far ${far}).`);
    }
    next = normalizeClipping({ enabled: true, mode: 'slab', near, far, nearActive: true, farActive: true });
  } else if (action === 'planes') {
    if (args.length !== 3) throw new Error('Usage: clip planes, <near>, <far>');
    const near = parseDistance(args[1], 'clip near');
    const far = parseDistance(args[2], 'clip far');
    if (near < 0.1 || near > 500) throw new Error(`clip planes: near must be between 0.1 and 500 Å (got ${near}).`);
    if (far < 0 || far > 1000) throw new Error(`clip planes: far must be between 0 and 1000 Å (got ${far}).`);
    next = normalizeClipping({ enabled: true, mode: 'slab', near, far, nearActive: true, farActive: true });
  } else {
    throw new Error(`clip: unknown mode '${action}'. Use off, near, far, slab or planes.`);
  }
  const changed = !clippingEquals(state.clipping, next);
  if (changed) {
    state.clipping = next;
    ctx.markChanged();
  }
  return {
    status: changed ? 'ok' : 'noop',
    message: changed ? `Clipping: ${clipCommandLine(next)}.` : `Clipping already ${clipCommandLine(next)}.`,
  };
};
function requireName(raw: string | undefined, what: string): string {
  const name = raw === undefined ? '' : argText(raw).trim();
  if (!name) throw new Error(`${what}: scene name cannot be empty.`);
  return name;
}

export const sceneHandler: CommandHandler = (ctx, args): CommandRunResult => {
  const state = ctx.state;
  const action = args.length > 0 ? argText(args[0]).toLowerCase() : '';
  if (action === 'list') {
    if (args.length !== 1) throw new Error('Usage: scene list');
    const names = state.scenes.map((scene) => `${scene.name} (${scene.id}, ${scene.camera ? 'camera' : 'no camera'})`);
    return {
      status: 'ok',
      message: names.length ? `Scenes: ${names.join('; ')}.` : 'No scenes stored.',
    };
  }
  if (action === 'store') {
    if (args.length !== 2) throw new Error('Usage: scene store, <name>');
    const name = requireName(args[1], 'scene store');
    if (findSceneByName(state, name)) throw new Error(`Scene '${name}' already exists; choose a different name.`);
    const scene = snapshotScene(state, name, ctx.getCameraSnapshot());
    state.scenes.push(scene);
    ctx.markChanged();
    return {
      status: 'ok',
      message: `Stored scene '${name}' (${scene.id}${scene.camera ? ', camera captured' : ', no live camera'}).`,
    };
  }
  if (action === 'recall') {
    if (args.length !== 2) throw new Error('Usage: scene recall, <name>');
    const name = requireName(args[1], 'scene recall');
    const scene = requireSceneByName(state, name);
    applySceneToState(state, scene);
    if (scene.camera) ctx.setCameraSnapshot(cloneCameraSnapshot(scene.camera));
    ctx.markChanged();
    return {
      status: 'ok',
      message: `Recalled scene '${name}'.`,
    };
  }
  if (action === 'rename') {
    if (args.length !== 3) throw new Error('Usage: scene rename, <old>, <new>');
    const oldName = requireName(args[1], 'scene rename');
    const newName = requireName(args[2], 'scene rename');
    const scene = requireSceneByName(state, oldName);
    if (oldName === newName) return { status: 'noop', message: `Scene is already named '${oldName}'.` };
    if (findSceneByName(state, newName)) throw new Error(`Scene '${newName}' already exists; choose a different name.`);
    scene.name = newName;
    ctx.markChanged();
    return { status: 'ok', message: `Renamed scene '${oldName}' to '${newName}'.` };
  }
  if (action === 'delete') {
    if (args.length !== 2) throw new Error('Usage: scene delete, <name>');
    const name = requireName(args[1], 'scene delete');
    const idx = state.scenes.findIndex((scene) => scene.name === name);
    if (idx < 0) throw new Error(`Scene '${name}' was not found.`);
    state.scenes.splice(idx, 1);
    ctx.markChanged();
    return { status: 'ok', message: `Deleted scene '${name}'.` };
  }
  throw new Error('Usage: scene store|recall|rename|delete|list[, names]');
};

function resolveStructure(state: CommandContext['state'], raw: string): { id: string; name: string } {
  const name = argText(raw).trim();
  if (!name) throw new Error('superpose: structure name cannot be empty.');
  const found = findObjectByName(state, name) ?? findObject(state, name);
  if (!found) throw new Error(`superpose: structure '${name}' was not found.`);
  return { id: found.id, name: found.name };
}

export const superposeHandler: CommandHandler = (ctx, args): CommandRunResult => {
  if (args.length < 2 || args.length > 3) {
    throw new Error('Usage: superpose <mobile>, <reference>[, fit=backbone|ca]  (sequence matching; explicit atom pairs use the Superpose panel or API)');
  }
  const mobile = resolveStructure(ctx.state, args[0]);
  const reference = resolveStructure(ctx.state, args[1]);
  let fitAtoms: 'backbone' | 'ca' = 'backbone';
  if (args.length === 3) {
    const raw = argText(args[2]).toLowerCase();
    const value = raw.startsWith('fit=') ? raw.slice(4) : raw;
    if (value !== 'backbone' && value !== 'ca') {
      throw new Error(`superpose: fit must be backbone or ca (got '${argText(args[2])}').`);
    }
    fitAtoms = value;
  }
  const outcome = applySuperposeToState(ctx.state, {
    mobileId: mobile.id,
    referenceId: reference.id,
    method: 'sequence',
    fitAtoms,
  });
  if (!outcome.ok) throw new Error(outcome.error || 'superpose failed.');
  ctx.markChanged();
  if (outcome.resultId) ctx.setActiveResult(outcome.resultId);
  return {
    status: 'ok',
    message: `Superposed ${mobile.name} onto ${reference.name}: ${outcome.pairCount} pairs, RMSD ${outcome.rmsdBefore.toFixed(3)} → ${outcome.rmsdAfter.toFixed(3)} Å (Horn rigid fit; not PyMOL super/cealign).`,
    ...(outcome.warnings && outcome.warnings.length > 0 ? { warnings: outcome.warnings } : {}),
  };
};
