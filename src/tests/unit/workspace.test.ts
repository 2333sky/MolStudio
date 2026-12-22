import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { StudioSession } from '../../stores/session';
import { projectId } from '../../workspace';

describe('project workspace', () => {
  it('uses stable project IDs without exposing the working directory', async () => {
    const id = await projectId('/private/proj');
    expect(id).toMatch(/^pi-[a-f0-9]{64}$/);
    expect(await projectId('/private/proj')).toBe(id);
    expect(await projectId('/private/other')).not.toBe(id);
    await expect(projectId('')).rejects.toThrow();
  });
  it('round trips exact atoms, rejects stale keys and clears selections', async () => {
    const session = new StudioSession();
    const pdb = readFileSync('services/tmol/gly.pdb', 'utf8');
    await session.openPdbText(pdb, 'input.pdb');
    const id = session.getView().objects[0].id;
    await session.applySelectionExpression('resi 2');
    expect(session.workspaceSelection(id)).toHaveLength(4);
    const keys = ['A:1:GLY:CA'];
    expect(session.workspaceSelection(id, keys)).toEqual(keys);
    expect(session.getView().selection.atomCount).toBe(1);
    expect(() => session.workspaceSelection(id, ['A:99:GLY:CA'])).toThrow();
    expect(session.workspaceSelection(id)).toEqual(keys);
    expect(session.workspaceSelection(id, [])).toEqual([]);
  });
});
