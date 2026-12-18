import type { CommandContext, CommandHandler, CommandRunResult } from '../context';
import { argText, parseFiniteNumber } from '../helpers';
import { clipCommandLine, clippingEquals, normalizeClipping } from '../../domain/clipping';
import type { ClippingSettings } from '../../domain/types';
import { findObject, findObjectByName } from '../../domain/state';
import { applySuperposeToState } from '../../tools/superposeRun';
import {
  applySceneToState,
  findSceneByName,
  requireSceneByName,
  snapshotScene,
} from '../../tools/scenesRun';
import { cloneCameraSnapshot, type CameraSnapshot } from '../../domain/scenes';

/** Whitelisted PyMOL settings accepted by `set` / `unset`. Anything else is rejected. */
export const P1_SETTINGS = ['stick_radius', 'orthoscopic', 'bg_rgb'] as const;
export type P1SettingKey = (typeof P1_SETTINGS)[number];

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
    `Unsupported setting '${key}'. This build implements only: ${P1_SETTINGS.join(', ')} (global scope; no per-selection overrides).`,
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
    return { changed, detail: `orthoscopic = ${ortho ? 'on' : 'off'} (camera ${mode})` };
  }
  const hex = parseRgbSetting(rawValue);
  const changed = state.lighting.background !== hex;
  if (changed) state.lighting.background = hex;
  return { changed, detail: `bg_rgb = [${hex}]` };
}

export const setHandler: CommandHandler = (ctx, args): CommandRunResult => {
  if (args.length !== 2) {
    throw new Error(`Usage: set <${P1_SETTINGS.join('|')}>, <value> (global scope).`);
  }
  const key = argText(args[0]);
  const outcome = mutateSetting(ctx, args[0], args[1]);
  if (outcome.changed) ctx.markChanged();
  return {
    status: outcome.changed ? 'ok' : 'noop',
    message: outcome.changed ? `Set ${outcome.detail}.` : `Already ${outcome.detail}.`,
  };
};

const SETTING_DEFAULTS: Record<P1SettingKey, string> = {
  stick_radius: '0.2',
  orthoscopic: 'off',
  bg_rgb: '[1, 1, 1]',
};

export const unsetHandler: CommandHandler = (ctx, args): CommandRunResult => {
  if (args.length !== 1) {
    throw new Error(`Usage: unset <${P1_SETTINGS.join('|')}> (global scope).`);
  }
  const key = argText(args[0]).toLowerCase() as P1SettingKey;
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
  if (args.length === 0) throw new Error('Usage: clip off | clip near|far, <distance> | clip slab, <near>, <far>');
  const action = argText(args[0]).toLowerCase();
  let next: ClippingSettings;
  if (action === 'off') {
    if (args.length !== 1) throw new Error('Usage: clip off');
    next = normalizeClipping({ enabled: false });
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
        ? normalizeClipping({ enabled: true, mode: 'near', near: value, far: Math.max(value, current.far) })
        : normalizeClipping({ enabled: true, mode: 'far', near: Math.min(value, current.near), far: value });
  } else if (action === 'slab') {
    if (args.length !== 3) throw new Error('Usage: clip slab, <near>, <far>');
    const near = parseDistance(args[1], 'clip near');
    const far = parseDistance(args[2], 'clip far');
    if (near < 0.1 || near > 500) throw new Error(`clip slab: near must be between 0.1 and 500 Å (got ${near}).`);
    if (far < near || far > 1000) {
      throw new Error(`clip slab: far must satisfy near ≤ far ≤ 1000 Å (got near ${near}, far ${far}).`);
    }
    next = normalizeClipping({ enabled: true, mode: 'slab', near, far });
  } else {
    throw new Error(`clip: unknown mode '${action}'. Use off, near, far or slab.`);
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
