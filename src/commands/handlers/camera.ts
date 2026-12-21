import type { CommandContext, CommandHandler } from '../context';
import { argText, parseFiniteNumber, requireNonEmptyTarget, resolveTarget } from '../helpers';

/**
 * PyMOL view commands (`orient` / `turn` / `move`).
 *
 * All three only move the camera: they never touch domain state, so they never
 * create an undo entry (same as `zoom` / `center` / `reset`). The camera maths
 * lives in the viewer (`ViewerPort.turnCamera` / `moveCamera` /
 * `orientSelection`); the session exposes them on the command context.
 */

function guardArgs(args: string[], min: number, max: number, usage: string): void {
  if (args.length < min || args.length > max) throw new Error(`Usage: ${usage}`);
}

const AXES = ['x', 'y', 'z'] as const;
type Axis = (typeof AXES)[number];

function parseAxis(raw: string, command: string): Axis {
  const text = argText(raw);
  const axis = text.toLowerCase();
  if (axis !== 'x' && axis !== 'y' && axis !== 'z') {
    throw new Error(`${command}: axis must be x, y or z (got '${text}').`);
  }
  return axis;
}

/**
 * Camera primitives are optional on the context (headless fakes omit them).
 * Without a mounted viewer every camera command is a silent no-op, exactly like
 * `zoom` / `center` / `reset`; with a viewer but without the bridge it is a
 * wiring bug and must fail loudly instead of pretending the view changed.
 */
function requireCameraBridge(
  ctx: CommandContext,
  command: string,
  name: 'turnCamera' | 'moveCamera' | 'orientSelection',
): void {
  if (ctx.hasViewer() && typeof ctx[name] !== 'function') {
    throw new Error(`${command}: the viewer camera bridge (CommandContext.${name}) is not wired.`);
  }
}

export const orientHandler: CommandHandler = async (ctx, args) => {
  // PyMOL's `orient [selection [, state [, animate]]]`: only the selection is
  // meaningful here (no coordinate states, no animation), so extra arguments
  // are rejected instead of silently ignored.
  guardArgs(args, 0, 1, 'orient [selection]');
  const target = resolveTarget(ctx, args[0]);
  requireNonEmptyTarget(ctx, target, 'orient');
  requireCameraBridge(ctx, 'orient', 'orientSelection');
  if (ctx.hasViewer()) await ctx.orientSelection!(target.selection);
  return { status: 'ok', message: `Oriented on ${target.label}.` };
};

export const turnHandler: CommandHandler = async (ctx, args) => {
  guardArgs(args, 2, 2, 'turn <x|y|z>, <degrees>');
  const axis = parseAxis(args[0], 'turn');
  const degrees = parseFiniteNumber(args[1], 'turn angle');
  if (degrees === 0) {
    return { status: 'noop', message: 'turn: the angle is 0°, the camera is unchanged.' };
  }
  requireCameraBridge(ctx, 'turn', 'turnCamera');
  if (ctx.hasViewer()) await ctx.turnCamera!(axis, degrees);
  return { status: 'ok', message: `Turned ${degrees}° around the ${axis} axis.` };
};

export const moveHandler: CommandHandler = async (ctx, args) => {
  // Three numbers are the vector form (`move <x>, <y>, <z>`); PyMOL's native
  // two-argument shorthand (`move x, 5`) is accepted as well.
  guardArgs(args, 2, 3, 'move <x>, <y>, <z>');
  let dx: number;
  let dy: number;
  let dz: number;
  if (args.length === 3) {
    dx = parseFiniteNumber(args[0], 'move x');
    dy = parseFiniteNumber(args[1], 'move y');
    dz = parseFiniteNumber(args[2], 'move z');
  } else {
    const rawAxis = argText(args[0]);
    if (rawAxis.toLowerCase() !== 'x' && rawAxis.toLowerCase() !== 'y' && rawAxis.toLowerCase() !== 'z') {
      throw new Error(
        `move: expected three numbers (dx, dy, dz) or an axis plus a distance (got '${rawAxis}').`,
      );
    }
    const axis = parseAxis(args[0], 'move');
    const distance = parseFiniteNumber(args[1], 'move distance');
    dx = axis === 'x' ? distance : 0;
    dy = axis === 'y' ? distance : 0;
    dz = axis === 'z' ? distance : 0;
  }
  if (dx === 0 && dy === 0 && dz === 0) {
    return { status: 'noop', message: 'move: the offset is 0 Å, the camera is unchanged.' };
  }
  requireCameraBridge(ctx, 'move', 'moveCamera');
  if (ctx.hasViewer()) await ctx.moveCamera!(dx, dy, dz);
  return { status: 'ok', message: `Moved the camera by (${dx}, ${dy}, ${dz}) Å.` };
};
