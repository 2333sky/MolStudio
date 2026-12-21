import { describe, expect, it } from 'vitest';
import { StudioSession } from '@/stores/session';
import { getCommandSpec } from '@/commands/registry';
import type { CommandContext } from '@/commands/context';
import { cloneDomain, type DomainState } from '@/domain/state';
import { selectionSize, type AtomSelection } from '@/domain/atoms';
import { createSelectionEvalContext, evaluateSelectionText } from '@/selection/evaluate';

function ATOM(serial: number, name: string, resn: string, chain: string, x: number): string {
  const line = Array<string>(80).fill(' ');
  const put = (start: number, value: string) => {
    for (let i = 0; i < value.length; i++) line[start + i] = value[i];
  };
  put(0, resn === 'MK1' ? 'HETATM' : 'ATOM  ');
  put(6, String(serial).padStart(5));
  put(12, name.padEnd(4));
  put(17, resn.padStart(3));
  put(21, chain);
  put(22, String(1).padStart(4));
  put(30, x.toFixed(3).padStart(8));
  put(38, '0.000'.padStart(8));
  put(46, '0.000'.padStart(8));
  put(54, '  1.00');
  put(60, ' 20.00');
  put(76, name[0].padStart(2));
  return line.join('');
}

const PDB = [
  'HEADER    CAMERA COMMAND FIXTURE',
  ATOM(1, 'N', 'ALA', 'A', 0.0),
  ATOM(2, 'CA', 'ALA', 'A', 1.5),
  ATOM(3, 'C', 'ALA', 'A', 2.5),
  ATOM(4, 'O', 'ALA', 'A', 2.5),
  ATOM(5, 'CB', 'ALA', 'A', 2.0),
  ATOM(6, 'C1', 'MK1', 'B', 3.5),
  ATOM(7, 'O1', 'MK1', 'B', 4.2),
  ATOM(8, 'N1', 'MK1', 'B', 3.8),
  'END',
].join('\n');

function domainOf(session: StudioSession): DomainState {
  return (session as unknown as { domain: DomainState }).domain;
}

interface CameraCalls {
  turn: ['x' | 'y' | 'z', number][];
  move: [number, number, number][];
  orient: AtomSelection[];
}

/** Minimal context with a mounted viewer and the three camera bridges. */
function makeCameraContext(
  state: DomainState,
  options: { viewer?: boolean; bridge?: boolean } = {},
): { ctx: CommandContext; calls: CameraCalls } {
  const calls: CameraCalls = { turn: [], move: [], orient: [] };
  const viewer = options.viewer ?? true;
  const bridge = options.bridge ?? true;
  const ctx = {
    state,
    source: 'cli',
    markChanged: () => undefined,
    isChanged: () => false,
    resolveSelection: (expr: string) =>
      evaluateSelectionText(expr, createSelectionEvalContext(state)),
    selectionText: () => 'all',
    hasViewer: () => viewer,
    ...(bridge
      ? {
          turnCamera: (axis: 'x' | 'y' | 'z', degrees: number) => {
            calls.turn.push([axis, degrees]);
          },
          moveCamera: (dx: number, dy: number, dz: number) => {
            calls.move.push([dx, dy, dz]);
          },
          orientSelection: (selection: AtomSelection) => {
            calls.orient.push(selection);
          },
        }
      : {}),
  } as unknown as CommandContext;
  return { ctx, calls };
}

describe('camera command registry', () => {
  it('registers orient / turn / move as working p1 commands', () => {
    const orient = getCommandSpec('orient');
    const turn = getCommandSpec('turn');
    const move = getCommandSpec('move');
    expect(orient?.usage).toBe('orient [selection]');
    expect(turn?.usage).toBe('turn <x|y|z>, <degrees>');
    expect(move?.usage).toBe('move <x>, <y>, <z>');
    for (const spec of [orient, turn, move]) {
      expect(spec?.phase).toBe('p1');
      expect(spec?.compatibility).toBe('approximate');
      expect(typeof spec?.handler).toBe('function');
    }
  });
});

describe('orient', () => {
  it('sends the resolved selection to the viewer bridge', async () => {
    const session = new StudioSession();
    await session.openPdbText(PDB, '1hsg');
    const { ctx, calls } = makeCameraContext(cloneDomain(domainOf(session)));

    const polymer = await getCommandSpec('orient')!.handler(ctx, ['polymer'], '');
    expect(polymer).toMatchObject({ status: 'ok', message: 'Oriented on polymer.' });
    expect(calls.orient).toHaveLength(1);
    expect(selectionSize(calls.orient[0]!)).toBe(5);

    const all = await getCommandSpec('orient')!.handler(ctx, [], '');
    expect(all).toMatchObject({ status: 'ok', message: 'Oriented on all.' });
    expect(selectionSize(calls.orient[1]!)).toBe(8);
  });

  it('is a silent no-op without a viewer and rejects empty selections', async () => {
    const session = new StudioSession();
    const noStructure = await session.executeCommand('orient');
    expect(noStructure.status).toBe('error');
    expect(noStructure.message).toBe('orient: no structure loaded.');

    await session.openPdbText(PDB, '1hsg');
    const ok = await session.executeCommand('orient polymer');
    expect(ok.status).toBe('ok');
    expect(ok.message).toBe('Oriented on polymer.');

    const empty = await session.executeCommand('orient resn ZZZ');
    expect(empty.status).toBe('error');
    expect(empty.message).toBe("orient: selection 'resn ZZZ' matched no atoms.");

    const tooMany = await session.executeCommand('orient polymer, 1');
    expect(tooMany.status).toBe('error');
    expect(tooMany.message).toBe('Usage: orient [selection]');

    // Camera-only: the domain is untouched.
    expect(domainOf(session).objects).toHaveLength(1);
  });

  it('fails loudly when the viewer bridge is missing', async () => {
    const session = new StudioSession();
    await session.openPdbText(PDB, '1hsg');
    const { ctx } = makeCameraContext(cloneDomain(domainOf(session)), { bridge: false });
    await expect(getCommandSpec('orient')!.handler(ctx, ['all'], '')).rejects.toThrow(
      'orient: the viewer camera bridge (CommandContext.orientSelection) is not wired.',
    );
  });
});

describe('turn', () => {
  it('rotates around the requested screen axis', async () => {
    const { ctx, calls } = makeCameraContext(cloneDomain(domainOf(new StudioSession())));
    const result = await getCommandSpec('turn')!.handler(ctx, ['z', '90'], '');
    expect(result).toMatchObject({ status: 'ok', message: 'Turned 90° around the z axis.' });
    expect(calls.turn).toEqual([['z', 90]]);

    const negative = await getCommandSpec('turn')!.handler(ctx, ['X', '-45.5'], '');
    expect(negative).toMatchObject({ status: 'ok' });
    expect(calls.turn[1]).toEqual(['x', -45.5]);
  });

  it('rejects unknown axes, non-numeric angles and wrong arity', async () => {
    const session = new StudioSession();
    const axis = await session.executeCommand('turn q, 10');
    expect(axis.status).toBe('error');
    expect(axis.message).toBe("turn: axis must be x, y or z (got 'q').");

    const angle = await session.executeCommand('turn z, abc');
    expect(angle.status).toBe('error');
    expect(angle.message).toBe("turn angle: expected a number, got 'abc'.");

    const arity = await session.executeCommand('turn z');
    expect(arity.status).toBe('error');
    expect(arity.message).toBe('Usage: turn <x|y|z>, <degrees>');
  });

  it('treats a 0 degree turn as a no-op and creates no undo entry', async () => {
    const session = new StudioSession();
    const zero = await session.executeCommand('turn x, 0');
    expect(zero.status).toBe('noop');
    expect(zero.message).toBe('turn: the angle is 0°, the camera is unchanged.');
    expect(session.getView().canUndo).toBe(false);

    const ok = await session.executeCommand('turn y, 15');
    expect(ok.status).toBe('ok');
    // Camera-only commands never commit domain state.
    expect(session.getView().canUndo).toBe(false);
  });

  it('fails loudly when the viewer bridge is missing', async () => {
    const { ctx } = makeCameraContext(cloneDomain(domainOf(new StudioSession())), { bridge: false });
    await expect(getCommandSpec('turn')!.handler(ctx, ['y', '10'], '')).rejects.toThrow(
      'turn: the viewer camera bridge (CommandContext.turnCamera) is not wired.',
    );
  });
});

describe('move', () => {
  it('translates the camera with the vector form and the PyMOL axis shorthand', async () => {
    const { ctx, calls } = makeCameraContext(cloneDomain(domainOf(new StudioSession())));

    const vector = await getCommandSpec('move')!.handler(ctx, ['2', '0', '-5'], '');
    expect(vector).toMatchObject({ status: 'ok', message: 'Moved the camera by (2, 0, -5) Å.' });
    expect(calls.move).toEqual([[2, 0, -5]]);

    const axis = await getCommandSpec('move')!.handler(ctx, ['y', '3'], '');
    expect(axis).toMatchObject({ status: 'ok', message: 'Moved the camera by (0, 3, 0) Å.' });
    expect(calls.move[1]).toEqual([0, 3, 0]);
  });

  it('rejects non-numeric components, unknown axes and wrong arity', async () => {
    const session = new StudioSession();
    const badNumber = await session.executeCommand('move 1, two, 3');
    expect(badNumber.status).toBe('error');
    expect(badNumber.message).toBe("move y: expected a number, got 'two'.");

    const badAxis = await session.executeCommand('move 1, 2');
    expect(badAxis.status).toBe('error');
    expect(badAxis.message).toBe(
      "move: expected three numbers (dx, dy, dz) or an axis plus a distance (got '1').",
    );

    const arity = await session.executeCommand('move 1');
    expect(arity.status).toBe('error');
    expect(arity.message).toBe('Usage: move <x>, <y>, <z>');
  });

  it('treats a zero offset as a no-op', async () => {
    const session = new StudioSession();
    const zero = await session.executeCommand('move 0, 0, 0');
    expect(zero.status).toBe('noop');
    expect(zero.message).toBe('move: the offset is 0 Å, the camera is unchanged.');
    const zeroAxis = await session.executeCommand('move x, 0');
    expect(zeroAxis.status).toBe('noop');
    expect(session.getView().canUndo).toBe(false);
  });

  it('fails loudly when the viewer bridge is missing', async () => {
    const { ctx } = makeCameraContext(cloneDomain(domainOf(new StudioSession())), { bridge: false });
    await expect(getCommandSpec('move')!.handler(ctx, ['1', '2', '3'], '')).rejects.toThrow(
      'move: the viewer camera bridge (CommandContext.moveCamera) is not wired.',
    );
  });
});
