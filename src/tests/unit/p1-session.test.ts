import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { StudioSession } from '@/stores/session';
import type { ViewerPort } from '@/engine/types';
import { parseProjectJson, serializeProject } from '@/persistence/project';
import { parsePdbRawAtomsFallback } from '@/domain/pdb';
import { clippingEquals } from '@/domain/clipping';
import type { RawAtom } from '@/domain/atoms';
import {
  sceneFileChecksum,
  type SceneFile,
  type SceneFilePayload,
} from '@/domain/scenes';

const ROOT = process.cwd();
const UBQ = readFileSync(resolve(ROOT, 'tests/fixtures/selection/1ubq.pdb'), 'utf8');

/** Rotate 90° about +Z and translate, rewriting PDB x/y/z columns. */
function transformedPdb(text: string): string {
  return text
    .split('\n')
    .map((line) => {
      if (!/^(ATOM  |HETATM)/.test(line)) return line;
      const x = Number(line.slice(30, 38));
      const y = Number(line.slice(38, 46));
      const z = Number(line.slice(46, 54));
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return line;
      // R = 90° about Z: (x, y, z) -> (-y, x, z); t = (10, -5, 3)
      const nx = -y + 10;
      const ny = x - 5;
      const nz = z + 3;
      return `${line.slice(0, 30)}${nx.toFixed(3).padStart(8)}${ny.toFixed(3).padStart(8)}${nz.toFixed(3).padStart(8)}${line.slice(54)}`;
    })
    .join('\n');
}

function coords(session: StudioSession, objectName: string) {
  const view = session.getView();
  const objects = view.objects;
  void objects;
  return (session as unknown as { domain: { objects: { name: string; atoms: { name: string; resi: string; chain: string; x: number; y: number; z: number }[] }[] } }).domain.objects.find(
    (obj) => obj.name === objectName,
  )!.atoms;
}

function domainOf(session: StudioSession) {
  return (session as unknown as { domain: import('@/domain/state').DomainState }).domain;
}

function makeViewer(
  initialCamera: unknown = null,
  mmcifRawAtoms?: (params: { format?: string; sourceText: string }) => RawAtom[],
) {
  let camera: unknown = initialCamera;
  const calls: {
    set: unknown[];
    loads: number;
    removed: string[];
    loadSources: { objectId: string; format: string; sourceText: string }[];
  } = { set: [], loads: 0, removed: [], loadSources: [] };
  const viewer = {
    mount: async () => {},
    unmount: async () => {},
    isMounted: () => true,
    loadObject: async (objectId: string, params: { format?: string; sourceText: string }) => {
      calls.loads += 1;
      calls.loadSources.push({
        objectId,
        format: params.format ?? 'pdb',
        sourceText: params.sourceText,
      });
      const rawAtoms =
        params.format === 'mmcif'
          ? (mmcifRawAtoms?.(params) ?? [])
          : parsePdbRawAtomsFallback(params.sourceText);
      return { rawAtoms, bonds: [] };
    },
    removeObject: async (objectId: string) => {
      calls.removed.push(objectId);
    },
    clearObjects: async () => {},
    project: () => {},
    focusSelection: () => {},
    resetCamera: () => {
      camera = null;
    },
    setMousePreset: () => {},
    setPointerIntent: () => {},
    capturePng: async () => {},
    setXRay: () => {},
    pickAtomAt: () => undefined,
    findAtom: () => undefined,
    projectAtom: () => undefined,
    getCameraSnapshot: () => camera,
    setCameraSnapshot: (snapshot: unknown) => {
      calls.set.push(snapshot);
      camera = snapshot;
    },
  } as unknown as ViewerPort;
  return { viewer, calls, getCamera: () => camera };
}

describe('P1 set / unset whitelist', () => {
  it('sets and resets stick_radius, orthoscopic and bg_rgb', async () => {
    const session = new StudioSession();
    await session.openPdbText(UBQ, 'ubq');
    const set = await session.executeCommand('set stick_radius, 0.35');
    expect(set.status).toBe('ok');
    expect(session.getView().stickRadius).toBe(0.35);
    expect((await session.executeCommand('set stick_radius, 0.35')).status).toBe('noop');
    const unset = await session.executeCommand('unset stick_radius');
    expect(unset.status).toBe('ok');
    expect(session.getView().stickRadius).toBe(0.25);

    expect((await session.executeCommand('set orthoscopic, on')).status).toBe('ok');
    expect(session.getView().cameraMode).toBe('orthographic');
    expect((await session.executeCommand('unset orthoscopic')).status).toBe('ok');
    expect(session.getView().cameraMode).toBe('perspective');

    expect((await session.executeCommand('set bg_rgb, [0.5, 0.25, 1]')).status).toBe('ok');
    expect(session.getView().lighting.background).toBe('#8040ff');
    expect((await session.executeCommand('unset bg_rgb')).status).toBe('ok');
    expect(session.getView().lighting.background).toBe('#ffffff');
  });

  it('rejects unknown settings, bad values and per-selection scope', async () => {
    const session = new StudioSession();
    await session.openPdbText(UBQ, 'ubq');
    const unknown = await session.executeCommand('set sphere_scale, 0.5');
    expect(unknown.status).toBe('error');
    expect(unknown.message).toContain('Unsupported setting');
    expect(unknown.message).toContain('stick_radius, orthoscopic, bg_rgb');

    const range = await session.executeCommand('set stick_radius, 5');
    expect(range.status).toBe('error');
    expect(range.message).toContain('between 0.02 and 3.0');

    const bool = await session.executeCommand('set orthoscopic, maybe');
    expect(bool.status).toBe('error');
    expect(bool.message).toContain('on/off');

    const rgb = await session.executeCommand('set bg_rgb, [1, 2, 0]');
    expect(rgb.status).toBe('error');
    expect(rgb.message).toContain('outside 0..1');

    const scoped = await session.executeCommand('set stick_radius, 0.3, chain A');
    expect(scoped.status).toBe('error');
    expect(scoped.message).toContain('Usage: set');

    expect((await session.executeCommand('set orthoscopic, on')).status).toBe('ok');
    expect((await session.executeCommand('undo')).status).toBe('ok');
    expect(session.getView().cameraMode).toBe('perspective');
  });
});

describe('P1 clip command', () => {
  it('sets near/far/slab/off and validates ranges', async () => {
    const session = new StudioSession();
    await session.openPdbText(UBQ, 'ubq');
    expect((await session.executeCommand('clip near, 8')).status).toBe('ok');
    expect(session.getView().clipping).toMatchObject({ enabled: true, mode: 'near', near: 8 });
    expect((await session.executeCommand('clip far, 40')).status).toBe('ok');
    expect(session.getView().clipping).toMatchObject({ enabled: true, mode: 'far', far: 40 });
    expect((await session.executeCommand('clip slab, 5, 25')).status).toBe('ok');
    expect(session.getView().clipping).toMatchObject({ enabled: true, mode: 'slab', near: 5, far: 25 });
    expect((await session.executeCommand('clip off')).status).toBe('ok');
    expect(session.getView().clipping.enabled).toBe(false);

    const badSlab = await session.executeCommand('clip slab, 20, 10');
    expect(badSlab.status).toBe('error');
    expect(badSlab.message).toContain('near ≤ far');
    const badNear = await session.executeCommand('clip near, 0.01');
    expect(badNear.status).toBe('error');
    const badMode = await session.executeCommand('clip sideways, 3');
    expect(badMode.status).toBe('error');
    expect(badMode.message).toContain('unknown mode');
  });
});

describe('P1 scenes command and scene files', () => {
  it('stores, recalls, renames, deletes and lists scenes', async () => {
    const session = new StudioSession();
    await session.openPdbText(UBQ, 'ubq');
    await session.executeCommand('set stick_radius, 0.45');
    await session.executeCommand('hide sticks, all');
    const stored = await session.executeCommand('scene store, view one');
    expect(stored.status).toBe('ok');
    expect(session.getView().scenes).toHaveLength(1);
    const sceneId = session.getView().scenes[0].id;

    await session.executeCommand('set stick_radius, 0.25');
    await session.executeCommand('show sticks, all');
    await session.executeCommand('clip slab, 4, 30');
    const recall = await session.executeCommand('scene recall, view one');
    expect(recall.status).toBe('ok');
    expect(session.getView().stickRadius).toBe(0.45);
    expect(session.getView().clipping.enabled).toBe(false);
    expect(session.getView().scenes[0].id).toBe(sceneId);

    const dup = await session.executeCommand('scene store, view one');
    expect(dup.status).toBe('error');
    expect(dup.message).toContain('already exists');

    expect((await session.executeCommand('scene rename, view one, renamed')).status).toBe('ok');
    expect(session.getView().scenes[0].name).toBe('renamed');
    expect((await session.executeCommand('scene list')).message).toContain('renamed');
    expect((await session.executeCommand('scene delete, renamed')).status).toBe('ok');
    expect(session.getView().scenes).toHaveLength(0);
    expect((await session.executeCommand('scene recall, renamed')).status).toBe('error');
  });

  it('round-trips a scene file and rejects tampering / missing objects', async () => {
    const session = new StudioSession();
    await session.openPdbText(UBQ, 'ubq');
    const sceneId = await session.captureScene('snap');
    const text = session.exportSceneFile(sceneId);
    await session.deleteScene(sceneId);
    const importedId = await session.importSceneFile(text);
    expect(importedId).not.toBe(sceneId);
    expect(session.getView().scenes[0].name).toBe('snap');

    const tampered = text.replace('"snap"', '"hacked"');
    await expect(session.importSceneFile(tampered)).rejects.toThrow(/checksum mismatch/i);

    const other = new StudioSession();
    await other.openPdbText(transformedPdb(UBQ), 'ubq');
    await other.deleteScene((await other.captureScene('tmp')));
    await expect(other.importSceneFile(text)).rejects.toThrow(/does not match the loaded structure/);
  });

  it('clamps scene-file clipping to far >= near and stick radius to the supported range', async () => {
    const session = new StudioSession();
    await session.openPdbText(UBQ, 'ubq');
    const sceneId = await session.captureScene('clamp-test');
    const file = JSON.parse(session.exportSceneFile(sceneId)) as SceneFile;
    file.scene.clipping = { enabled: true, mode: 'slab', near: 40, far: 10 };
    file.scene.stickRadius = 9;
    const normalizedScene = {
      ...file.scene,
      clipping: { enabled: true, mode: 'slab' as const, near: 40, far: 40 },
      stickRadius: 3,
    };
    const payload: SceneFilePayload = {
      format: file.format,
      version: file.version,
      exportedAt: file.exportedAt,
      scene: normalizedScene,
      objects: file.objects,
    };
    file.checksum = sceneFileChecksum(payload);
    await session.deleteScene(sceneId);
    const importedId = await session.importSceneFile(JSON.stringify(file));
    const imported = domainOf(session).scenes.find((scene) => scene.id === importedId)!;
    expect(imported.clipping).toEqual({ enabled: true, mode: 'slab', near: 40, far: 40 });
    expect(imported.stickRadius).toBe(3);
  });

  it('persists P1 visual state and scenes in the project file', async () => {
    const session = new StudioSession();
    await session.openPdbText(UBQ, 'ubq');
    await session.executeCommand('set stick_radius, 0.4');
    await session.executeCommand('set orthoscopic, on');
    await session.executeCommand('clip slab, 6, 22');
    await session.executeCommand('scene store, saved');
    const text = JSON.stringify(
      serializeProject(domainOf(session), { profile: session.getView().profile, camera: null }),
    );
    const parsed = parseProjectJson(text);
    expect(parsed.clipping).toMatchObject({ enabled: true, mode: 'slab', near: 6, far: 22 });
    expect(parsed.cameraMode).toBe('orthographic');
    expect(parsed.stickRadius).toBe(0.4);
    expect(parsed.scenes?.map((scene) => scene.name)).toEqual(['saved']);
  });
});

describe('P1 superpose', () => {
  it('sequence superpose recovers a known rigid transform and restores with undo', async () => {
    const session = new StudioSession();
    await session.openPdbText(UBQ, 'reference');
    await session.openPdbText(transformedPdb(UBQ), 'mobile');
    const view = session.getView();
    const mobileId = view.objects.find((obj) => obj.name === 'mobile')!.id;
    const referenceId = view.objects.find((obj) => obj.name === 'reference')!.id;

    const preview = session.previewSuperpose({
      mobileId,
      referenceId,
      method: 'sequence',
      fitAtoms: 'ca',
    });
    expect(preview.ok).toBe(true);
    expect(preview.pairCount).toBeGreaterThan(50);
    expect(preview.rmsdBefore).toBeGreaterThan(5);
    expect(preview.rmsdAfter).toBeLessThan(0.01);

    const outcome = await session.applySuperpose({
      mobileId,
      referenceId,
      method: 'sequence',
      fitAtoms: 'ca',
    });
    expect(outcome.ok).toBe(true);
    expect(outcome.resultId).toBeTruthy();
    expect(outcome.overlayId).toBeTruthy();
    const result = session.getView().results.find((r) => r.id === outcome.resultId)!;
    expect(result.rows.length).toBe(outcome.pairCount);
    const internal = domainOf(session).results.find((r) => r.id === outcome.resultId)!;
    expect(internal.provenance.algorithm).toBe('horn-kabsch+sequence');
    expect(internal.provenance.parameters.rmsdDefinition).toContain('sqrt(mean');
    const mobileObj = domainOf(session).objects.find((obj) => obj.id === mobileId)!;
    expect(mobileObj.superpose?.transform.rotation).toBeDefined();
    const mobileAtoms = coords(session, 'mobile');
    const referenceAtoms = coords(session, 'reference');
    expect(mobileAtoms.length).toBe(referenceAtoms.length);
    for (let i = 0; i < mobileAtoms.length; i += 1) {
      expect(Math.abs(mobileAtoms[i].x - referenceAtoms[i].x)).toBeLessThan(0.02);
      expect(Math.abs(mobileAtoms[i].y - referenceAtoms[i].y)).toBeLessThan(0.02);
      expect(Math.abs(mobileAtoms[i].z - referenceAtoms[i].z)).toBeLessThan(0.02);
    }

    expect((await session.executeCommand('undo')).status).toBe('ok');
    const undone = domainOf(session).objects.find((obj) => obj.id === mobileId)!;
    expect(undone.superpose).toBeUndefined();
    const restored = coords(session, 'mobile');
    const transformed = transformedPdb(UBQ)
      .split('\n')
      .filter((line) => /^(ATOM  |HETATM)/.test(line));
    expect(Math.abs(restored[0].x - Number(transformed[0].slice(30, 38)))).toBeLessThan(0.002);

    expect((await session.executeCommand('redo')).status).toBe('ok');
    expect(domainOf(session).objects.find((obj) => obj.id === mobileId)!.superpose).toBeDefined();
    await session.restoreCoordinates(mobileId);
    const afterRestore = domainOf(session).objects.find((obj) => obj.id === mobileId)!;
    expect(afterRestore.superpose).toBeUndefined();
    expect(afterRestore.atoms[0].x).toBeCloseTo(Number(transformed[0].slice(30, 38)), 2);
  });

  it('explicit atom pairs work via preview/apply and reject short or ambiguous pairs', async () => {
    const session = new StudioSession();
    await session.openPdbText(UBQ, 'reference');
    await session.openPdbText(transformedPdb(UBQ), 'mobile');
    const view = session.getView();
    const mobileId = view.objects.find((obj) => obj.name === 'mobile')!.id;
    const referenceId = view.objects.find((obj) => obj.name === 'reference')!.id;

    const pairs = [1, 2, 3, 4, 5].map((resi) => ({
      mobile: `chain A and resi ${resi} and name CA`,
      reference: `chain A and resi ${resi} and name CA`,
    }));
    const preview = session.previewSuperpose({
      mobileId,
      referenceId,
      method: 'explicit',
      fitAtoms: 'ca',
      explicitPairs: pairs,
    });
    expect(preview.ok).toBe(true);
    expect(preview.pairCount).toBe(5);
    expect(preview.rmsdAfter).toBeLessThan(0.01);

    const tooFew = session.previewSuperpose({
      mobileId,
      referenceId,
      method: 'explicit',
      fitAtoms: 'ca',
      explicitPairs: pairs.slice(0, 2),
    });
    expect(tooFew.ok).toBe(false);
    expect(tooFew.error).toContain('at least 3 valid single-atom pairs');

    const missing = session.previewSuperpose({
      mobileId: 'nope',
      referenceId,
      method: 'sequence',
      fitAtoms: 'ca',
    });
    expect(missing.ok).toBe(false);
    expect(missing.error).toContain('was not found');

    const same = session.previewSuperpose({
      mobileId,
      referenceId: mobileId,
      method: 'sequence',
      fitAtoms: 'ca',
    });
    expect(same.ok).toBe(false);
    expect(same.error).toContain('two different structures');
  });

  it('superpose command runs through the registry and is recorded as an extension event', async () => {
    const session = new StudioSession();
    await session.openPdbText(UBQ, 'reference');
    await session.openPdbText(transformedPdb(UBQ), 'mobile');
    const outcome = await session.executeCommand('superpose mobile, reference, fit=ca');
    expect(outcome.status).toBe('ok');
    expect(outcome.message).toContain('Horn rigid fit');
    const activeId = session.getView().activeResultId;
    expect(activeId).toBeTruthy();
    const mobileId = session.getView().objects.find((obj) => obj.name === 'mobile')!.id;
    const resultStatus = (await session.executeCommand('superpose mobile, nope')).status;
    expect(resultStatus).toBe('error');
    await session.restoreCoordinates(mobileId);
    const events = session.getView().events;
    expect(events.some((event) => event.command === 'superpose' && event.compatibility === 'extension')).toBe(true);
    const restoredResult = session.getView().results.find((r) => r.id === activeId)!;
    expect(restoredResult.status).toBe('stale');
  });
});

describe('P1 superpose viewer consistency and rejection', () => {
  async function flushViewer(session: StudioSession): Promise<void> {
    await (session as unknown as { requestViewerSync(state?: unknown): Promise<void> }).requestViewerSync();
  }

  it('rewrites the mounted viewer source with the same rigid transform as the domain atoms', async () => {
    const fake = makeViewer();
    const session = new StudioSession({ createViewer: async () => fake.viewer });
    await session.mountViewer({} as HTMLElement);
    await session.openPdbText(UBQ, 'reference');
    await session.openPdbText(transformedPdb(UBQ), 'mobile');
    await flushViewer(session);
    const mobileId = domainOf(session).objects.find((obj) => obj.name === 'mobile')!.id;
    const referenceId = domainOf(session).objects.find((obj) => obj.name === 'reference')!.id;
    const originalMobile = domainOf(session).objects.find((obj) => obj.id === mobileId)!;
    expect(originalMobile.superpose).toBeUndefined();

    const outcome = await session.applySuperpose({
      mobileId,
      referenceId,
      method: 'sequence',
      fitAtoms: 'ca',
    });
    expect(outcome.ok).toBe(true);
    await flushViewer(session);

    const mobileLoads = fake.calls.loadSources.filter((load) => load.objectId === mobileId);
    expect(mobileLoads.length).toBeGreaterThanOrEqual(2);
    const lastLoad = mobileLoads[mobileLoads.length - 1];
    const viewerAtoms = parsePdbRawAtomsFallback(lastLoad.sourceText);
    const domainMobile = domainOf(session).objects.find((obj) => obj.id === mobileId)!;
    const referenceAtoms = domainOf(session).objects.find((obj) => obj.id === referenceId)!.atoms;
    expect(viewerAtoms).toHaveLength(domainMobile.atoms.length);
    for (let index = 0; index < domainMobile.atoms.length; index += 1) {
      expect(viewerAtoms[index].x).toBeCloseTo(domainMobile.atoms[index].x, 2);
      expect(viewerAtoms[index].y).toBeCloseTo(domainMobile.atoms[index].y, 2);
      expect(viewerAtoms[index].z).toBeCloseTo(domainMobile.atoms[index].z, 2);
    }
    // The reloaded source is the fitted structure, not the original mobile pose.
    expect(Math.abs(viewerAtoms[0].x - referenceAtoms[0].x)).toBeLessThan(0.02);
  });

  it('rejects a multi-model PDB before mutation and keeps domain, undo and viewer untouched', async () => {
    const multimodel = readFileSync(resolve(ROOT, 'tests/fixtures/selection/multimodel.pdb'), 'utf8');
    const fake = makeViewer();
    const session = new StudioSession({ createViewer: async () => fake.viewer });
    await session.mountViewer({} as HTMLElement);
    await session.openPdbText(UBQ, 'reference');
    await session.openPdbText(multimodel, 'multi');
    await flushViewer(session);
    const mobileId = domainOf(session).objects.find((obj) => obj.name === 'multi')!.id;
    const referenceId = domainOf(session).objects.find((obj) => obj.name === 'reference')!.id;
    const tuples = () =>
      domainOf(session)
        .objects.find((obj) => obj.id === mobileId)!
        .atoms.map((atom) => [atom.x, atom.y, atom.z]);
    const atomsBefore = tuples();
    const loadsBefore = fake.calls.loads;
    const removedBefore = fake.calls.removed.length;

    const preview = session.previewSuperpose({
      mobileId,
      referenceId,
      method: 'sequence',
      fitAtoms: 'ca',
    });
    expect(preview.ok).toBe(false);
    expect(preview.error).toContain("Superpose cannot rewrite structure 'multi'");
    expect(preview.error).toContain('PDB coordinate rows (2) do not match loaded atoms (1)');

    const applied = await session.applySuperpose({
      mobileId,
      referenceId,
      method: 'sequence',
      fitAtoms: 'ca',
    });
    expect(applied.ok).toBe(false);
    expect(applied.error).toBe(preview.error);

    const command = await session.executeCommand('superpose multi, reference, fit=ca');
    expect(command.status).toBe('error');
    expect(command.message).toBe(preview.error);

    expect(tuples()).toEqual(atomsBefore);
    expect(domainOf(session).objects.find((obj) => obj.id === mobileId)!.superpose).toBeUndefined();
    expect(domainOf(session).results).toEqual([]);
    expect(session.getView().events.some((event) => event.command === 'superpose')).toBe(false);
    await flushViewer(session);
    expect(fake.calls.loads).toBe(loadsBefore);
    expect(fake.calls.removed.length).toBe(removedBefore);

    // One undo reverts the mobile load; no failed superpose entry was pushed.
    expect((await session.executeCommand('undo')).status).toBe('ok');
    expect(domainOf(session).objects.map((obj) => obj.name)).toEqual(['reference']);
  });

  it('rejects a multi-model mmCIF before mutation when Mol* loaded only the first model', async () => {
    const multimodel = readFileSync(resolve(ROOT, 'tests/fixtures/selection/multimodel.cif'), 'utf8');
    const fake = makeViewer(null, () => [
      {
        id: 1,
        chain: 'A',
        resSeq: 1,
        insCode: '',
        resn: 'HOH',
        name: 'O',
        altloc: '',
        elem: 'O',
        x: 0,
        y: 0,
        z: 0,
        isPolymer: false,
        isSolvent: true,
      },
    ]);
    const session = new StudioSession({ createViewer: async () => fake.viewer });
    await session.mountViewer({} as HTMLElement);
    await session.openPdbText(UBQ, 'reference');
    await session.openPdbText(multimodel, 'multi-cif.cif');
    await flushViewer(session);
    const mobileId = domainOf(session).objects.find((obj) => obj.name === 'multi-cif')!.id;
    const referenceId = domainOf(session).objects.find((obj) => obj.name === 'reference')!.id;
    expect(domainOf(session).objects.find((obj) => obj.id === mobileId)!.atoms).toHaveLength(1);

    const preview = session.previewSuperpose({
      mobileId,
      referenceId,
      method: 'sequence',
      fitAtoms: 'ca',
    });
    expect(preview.ok).toBe(false);
    expect(preview.error).toContain("Superpose cannot rewrite structure 'multi-cif'");
    expect(preview.error).toContain('mmCIF coordinate rows (2) do not match loaded atoms (1)');

    const applied = await session.applySuperpose({
      mobileId,
      referenceId,
      method: 'sequence',
      fitAtoms: 'ca',
    });
    expect(applied.ok).toBe(false);
    expect(applied.error).toBe(preview.error);
    expect(domainOf(session).objects.find((obj) => obj.id === mobileId)!.superpose).toBeUndefined();
    expect(domainOf(session).objects.find((obj) => obj.id === mobileId)!.atoms).toHaveLength(1);
  });
});

describe('P1 scene camera through mounted viewer', () => {
  it('captures the live camera on scene store and restores it on recall', async () => {
    const camera = {
      mode: 'perspective',
      fov: Math.PI / 4,
      position: [1, 2, 3],
      up: [0, 1, 0],
      target: [0, 0, 0],
      radius: 12,
      radiusMax: 50,
      fog: 50,
      clipFar: true,
      minNear: 5,
      minFar: 0,
    };
    const fake = makeViewer(camera);
    const session = new StudioSession({ createViewer: async () => fake.viewer });
    await session.mountViewer({} as HTMLElement);
    await session.openPdbText(UBQ, 'ubq');
    await session.executeCommand('scene store, with camera');
    const scene = domainOf(session).scenes[0];
    expect(scene.camera).toMatchObject({ position: [1, 2, 3], radius: 12 });
    // Move camera away.
    await session.executeCommand('set stick_radius, 0.5');
    fake.viewer.setCameraSnapshot({ ...camera, position: [9, 9, 9], radius: 30 });
    await session.executeCommand('scene recall, with camera');
    expect(session.getView().stickRadius).toBe(0.25);
    const last = fake.calls.set[fake.calls.set.length - 1] as { position: number[] };
    expect(last.position).toEqual([1, 2, 3]);
  });
});

describe('P1 PML export / import and event log', () => {
  it('exports replayable PML, comments omitted events, and validates imports', async () => {
    const session = new StudioSession();
    await session.openPdbText(UBQ, 'ubq');
    await session.executeCommand('select mobile, chain A');
    await session.executeCommand('pocket mobile');
    const sceneId = await session.captureScene('snap');
    const sceneFile = session.exportSceneFile(sceneId);
    await session.deleteScene(sceneId);
    await session.importSceneFile(sceneFile);
    const pml = session.exportPml();
    expect(pml.startsWith('# MolStudio P1 PML export')).toBe(true);
    expect(pml).toMatch(/# MolStudio extension commands in this file \(NOT valid PyMOL\): .*pocket/);
    expect(pml).toContain('select mobile, chain A');
    expect(pml).toContain('pocket mobile');
    expect(pml).toMatch(/# \[extension\] pocket/);
    expect(pml).toMatch(/# \[extension\] import_scene/);
    expect(pml).not.toMatch(/^import_scene/m);

    const log = JSON.parse(session.exportEventLog());
    expect(log.format).toBe('molstudio-event-log');
    expect(log.events.some((event: { command: string }) => event.command === 'pocket')).toBe(true);

    await expect(session.importPml('python\nprint("hi")\npython end')).rejects.toThrow(
      /rejected at line 1/,
    );
    await expect(session.importPml('system ls')).rejects.toThrow(/rejected at line 1/);
    await expect(session.importPml('select ok, chain A\nbogus x\nselect later, chain B')).rejects.toThrow(
      /rejected at line 2, column 1.*not in the import whitelist/,
    );
    const later = await session.importPml('select later, chain B');
    expect(later[0].status).toBe('ok');

    const outcomes = await session.importPml('select ok2, chain A');
    expect(outcomes[0].status).toBe('ok');
  });

  it('GUI operations are logged to events and PML', async () => {
    const session = new StudioSession();
    await session.openPdbText(UBQ, 'ubq');
    await session.setClipping({ enabled: true, mode: 'slab', near: 5, far: 20 });
    expect(session.getView().events.some((event) => event.command === 'clip')).toBe(true);
    expect(session.exportPml()).toContain('clip slab, 5, 20');
  });
});

describe('P1 superpose partial overlap and rejection', () => {
  it('aligns a truncated 10-residue mobile chain and reports pair table/rejections', async () => {
    const truncated = `${transformedPdb(UBQ)
      .split('\n')
      .filter((line) => {
        if (!/^(ATOM  |HETATM)/.test(line)) return false;
        const resi = Number(line.slice(22, 26).trim());
        return Number.isFinite(resi) && resi >= 1 && resi <= 10;
      })
      .join('\n')}\nEND\n`;
    const session = new StudioSession();
    await session.openPdbText(UBQ, 'reference');
    const beforeCount = (
      session.getView().objects.find((obj) => obj.name === 'reference') as { atomCount: number }
    ).atomCount;
    await session.openPdbText(truncated, 'mobile');
    const view = session.getView();
    const mobileId = view.objects.find((obj) => obj.name === 'mobile')!.id;
    const referenceId = view.objects.find((obj) => obj.name === 'reference')!.id;
    const preview = session.previewSuperpose({
      mobileId,
      referenceId,
      method: 'sequence',
      fitAtoms: 'backbone',
    });
    expect(preview.ok).toBe(true);
    expect(preview.alignedResidues).toBe(10);
    expect(preview.pairCount).toBeGreaterThanOrEqual(30);
    expect(preview.matchedPairs).toHaveLength(preview.pairCount);
    expect(preview.matchedPairs.every((pair) => pair.mobileKey && pair.referenceKey)).toBe(true);
    expect(preview.rejected).toBeGreaterThanOrEqual(0);
    expect(preview.rmsdAfter).toBeLessThan(0.01);
    const mobileAtomsBefore = domainOf(session).objects.find((obj) => obj.id === mobileId)!.atoms.length;
    const applied = await session.applySuperpose({ mobileId, referenceId, method: 'sequence', fitAtoms: 'backbone' });
    expect(applied.ok).toBe(true);
    const mobileObj = domainOf(session).objects.find((obj) => obj.id === mobileId)!;
    expect(mobileObj.atoms).toHaveLength(mobileAtomsBefore);
    expect(mobileObj.superpose?.pairCount).toBe(preview.pairCount);
    expect(mobileObj.superpose?.alignedResidues).toBe(10);
    expect(beforeCount).toBeGreaterThan(0);
  });

  it('errors instead of silently succeeding when fewer than 3 matched atoms exist', async () => {
    const caLine = UBQ.split('\n').find(
      (line) => /^ATOM/.test(line) && line.slice(12, 16).trim() === 'CA',
    );
    expect(caLine).toBeTruthy();
    const session = new StudioSession();
    await session.openPdbText(UBQ, 'reference');
    await session.openPdbText(`${caLine}\nEND\n`, 'tiny');
    const view = session.getView();
    const mobileId = view.objects.find((obj) => obj.name === 'tiny')!.id;
    const referenceId = view.objects.find((obj) => obj.name === 'reference')!.id;
    const preview = session.previewSuperpose({ mobileId, referenceId, method: 'sequence', fitAtoms: 'ca' });
    expect(preview.ok).toBe(false);
    expect(preview.error ?? '').toMatch(/No matching polymer chains\/residues|at least 3/);
    expect(preview.matchedPairs).toEqual([]);
  });
});

describe('P1 script batches and PML import errors', () => {
  it('stops at the first error, reports its line, commits a prefix by default and rolls back atomically', async () => {
    const session = new StudioSession();
    await session.openPdbText(UBQ, 'ubq');
    const names = () => domainOf(session).selections.map((item) => item.name);

    const outcomes = await session.executeScript(
      'select one, chain A\ncolor red, one\nbogus_cmd\nselect later, chain B',
    );
    expect(outcomes).toHaveLength(3);
    expect(outcomes[0].status).toBe('ok');
    expect(outcomes[1].status).toBe('ok');
    expect(outcomes[2].status).toBe('error');
    expect(outcomes[2].line).toBe(3);
    expect(outcomes[2].column).toBe(1);
    expect(names()).toContain('one');
    expect(names()).not.toContain('later');

    expect((await session.executeCommand('undo')).status).toBe('ok');
    expect(names()).not.toContain('one');
    expect(names()).not.toContain('later');

    const success = await session.executeScript('select a1, chain A\nselect a2, chain A', { atomic: true });
    expect(success.map((outcome) => outcome.status)).toEqual(['ok', 'ok']);
    expect(names()).toEqual(expect.arrayContaining(['a1', 'a2']));
    expect((await session.executeCommand('undo')).status).toBe('ok');
    expect(names()).not.toContain('a1');
    expect(names()).not.toContain('a2');
    expect((await session.executeCommand('redo')).status).toBe('ok');
    expect(names()).toEqual(expect.arrayContaining(['a1', 'a2']));

    const scriptBefore = session.getView().scriptLines.slice();
    const failed = await session.executeScript(
      'select z1, chain A\nset unknown_setting, 1\nselect z2, chain B',
      { atomic: true },
    );
    expect(failed).toHaveLength(2);
    expect(failed[0].status).toBe('ok');
    expect(failed[1].status).toBe('error');
    expect(failed[1].line).toBe(2);
    expect(failed[1].message).toContain('Unsupported setting');
    expect(names()).not.toContain('z1');
    expect(names()).not.toContain('z2');
    expect(session.getView().scriptLines).toEqual(scriptBefore);
    expect(session.getView().events).toEqual([]);
  });

  it('PML import preflight rejects before running, default commits prefix, atomic rolls back', async () => {
    const session = new StudioSession();
    await session.openPdbText(UBQ, 'ubq');
    const names = (s: StudioSession) => domainOf(s).selections.map((item) => item.name);

    await expect(
      session.importPml('select preflight_should_not_run, chain A\nbogus_cmd'),
    ).rejects.toThrow(/rejected at line 2, column 1/);
    expect(names(session)).not.toContain('preflight_should_not_run');

    const text = 'select pml_ok, chain A\nset unknown_setting, 1\nselect pml_later, chain B';
    const outcomes = await session.importPml(text);
    expect(outcomes).toHaveLength(2);
    expect(outcomes[0].status).toBe('ok');
    expect(outcomes[1].status).toBe('error');
    expect(outcomes[1].line).toBe(2);
    expect(names(session)).toContain('pml_ok');
    expect(names(session)).not.toContain('pml_later');

    const atomicSession = new StudioSession();
    await atomicSession.openPdbText(UBQ, 'ubq');
    const rolledBack = await atomicSession.importPml(text, { atomic: true });
    expect(rolledBack.some((outcome) => outcome.status === 'error')).toBe(true);
    expect(names(atomicSession)).not.toContain('pml_ok');
    expect(names(atomicSession)).not.toContain('pml_later');
    expect(atomicSession.getView().scriptLines).toEqual([]);
  });
});

describe('P1 GUI -> PML -> import equivalence and project reload', () => {
  it('round-trips GUI commands through exported PML with equivalent domain state', async () => {
    const first = new StudioSession();
    await first.openPdbText(UBQ, 'ubq');
    expect((await first.executeCommand('select alpha, chain A')).status).toBe('ok');
    expect((await first.executeCommand('color red, alpha')).status).toBe('ok');
    expect((await first.executeCommand('set stick_radius, 0.45')).status).toBe('ok');
    await first.setClipping({ enabled: true, mode: 'slab', near: 6, far: 20 });
    await first.captureScene('site');

    const pml = first.exportPml();
    expect(pml).toContain('select alpha, chain A');
    expect(pml).toContain('color red, alpha');
    expect(pml).toContain('set stick_radius, 0.45');
    expect(pml).toContain('clip slab, 6, 20');
    expect(pml).toContain('scene store, site');

    const second = new StudioSession();
    await second.openPdbText(UBQ, 'ubq');
    const outcomes = await second.importPml(pml);
    expect(outcomes.every((outcome) => outcome.status !== 'error')).toBe(true);
    expect(clippingEquals(second.getView().clipping, first.getView().clipping)).toBe(true);
    expect(second.getView().stickRadius).toBe(0.45);
    expect(domainOf(second).selections.map((item) => item.name)).toEqual(
      domainOf(first).selections.map((item) => item.name),
    );
    const objectId = domainOf(first).objects[0].id;
    expect([...(domainOf(second).colors.get(objectId) ?? new Map()).entries()].sort()).toEqual(
      [...(domainOf(first).colors.get(objectId) ?? new Map()).entries()].sort(),
    );
    expect(domainOf(second).scenes.map((scene) => scene.name)).toEqual(['site']);

    await second.executeCommand('clip off');
    await second.executeCommand('unset stick_radius');
    await second.executeCommand('color blue, alpha');
    await second.recallScene(domainOf(second).scenes[0].id);
    expect(clippingEquals(second.getView().clipping, first.getView().clipping)).toBe(true);
    expect(second.getView().stickRadius).toBe(0.45);
    expect([...(domainOf(second).colors.get(objectId) ?? new Map()).entries()].sort()).toEqual(
      [...(domainOf(first).colors.get(objectId) ?? new Map()).entries()].sort(),
    );
  });

  it('round-trips superpose, clip and scene through PML into a fresh session', async () => {
    const first = new StudioSession();
    await first.openPdbText(UBQ, 'reference');
    await first.openPdbText(transformedPdb(UBQ), 'mobile');
    expect((await first.executeCommand('superpose mobile, reference, fit=ca')).status).toBe('ok');
    expect((await first.executeCommand('clip slab, 5, 24')).status).toBe('ok');
    expect((await first.executeCommand('scene store, p1 state')).status).toBe('ok');
    const pml = first.exportPml();
    expect(pml).toContain('superpose mobile, reference, fit=ca');
    expect(pml).toContain('clip slab, 5, 24');
    expect(pml).toContain('scene store, p1 state');

    const second = new StudioSession();
    await second.openPdbText(UBQ, 'reference');
    await second.openPdbText(transformedPdb(UBQ), 'mobile');
    const outcomes = await second.importPml(pml);
    expect(outcomes.some((outcome) => outcome.status === 'error')).toBe(false);
    expect(outcomes.find((outcome) => outcome.message.includes('Horn rigid fit'))?.status).toBe('ok');
    expect(second.getView().clipping).toEqual(first.getView().clipping);
    expect(second.getView().scenes.map((scene) => scene.name)).toEqual(['p1 state']);
    const firstMobile = domainOf(first).objects.find((obj) => obj.name === 'mobile')!;
    const secondMobile = domainOf(second).objects.find((obj) => obj.name === 'mobile')!;
    expect(secondMobile.superpose).toBeDefined();
    expect(secondMobile.atoms).toHaveLength(firstMobile.atoms.length);
    for (let index = 0; index < firstMobile.atoms.length; index += 1) {
      expect(Math.abs(secondMobile.atoms[index].x - firstMobile.atoms[index].x)).toBeLessThan(0.01);
      expect(Math.abs(secondMobile.atoms[index].y - firstMobile.atoms[index].y)).toBeLessThan(0.01);
      expect(Math.abs(secondMobile.atoms[index].z - firstMobile.atoms[index].z)).toBeLessThan(0.01);
    }
    await second.executeCommand('clip off');
    await second.recallScene(domainOf(second).scenes[0].id);
    expect(second.getView().clipping).toEqual(first.getView().clipping);
  });

  it('saves and reopens clipping, scenes, camera and styles, then recalls the stored scene', async () => {
    const camera = {
      mode: 'perspective' as const,
      fov: Math.PI / 4,
      position: [1, 2, 3] as [number, number, number],
      up: [0, 1, 0] as [number, number, number],
      target: [0, 0, 0] as [number, number, number],
      radius: 12,
      radiusMax: 50,
      fog: 50,
      clipFar: true,
      minNear: 5,
      minFar: 0,
    };
    const fake = makeViewer(camera);
    const session = new StudioSession({ createViewer: async () => fake.viewer });
    await session.mountViewer({} as HTMLElement);
    await session.openPdbText(UBQ, 'ubq');
    await session.executeCommand('set stick_radius, 0.4');
    await session.executeCommand('clip slab, 5, 18');
    await session.executeCommand('color red, chain A');
    await session.captureScene('saved view');
    const project = serializeProject(domainOf(session), {
      profile: session.getView().profile,
      camera: fake.viewer.getCameraSnapshot(),
    });
    const json = JSON.stringify(project);

    const fake2 = makeViewer(null);
    const reopened = new StudioSession({ createViewer: async () => fake2.viewer });
    await reopened.mountViewer({} as HTMLElement);
    await reopened.openProjectFile({ text: async () => json } as File);
    expect(reopened.getView().objects).toHaveLength(1);
    expect(clippingEquals(reopened.getView().clipping, { enabled: true, mode: 'slab', near: 5, far: 18 })).toBe(true);
    expect(reopened.getView().stickRadius).toBe(0.4);
    expect(reopened.getView().scenes.map((scene) => scene.name)).toEqual(['saved view']);
    expect(reopened.getView().scenes[0].hasCamera).toBe(true);
    const restoredCamera = fake2.calls.set[fake2.calls.set.length - 1] as typeof camera;
    expect(restoredCamera.position).toEqual([1, 2, 3]);
    expect(restoredCamera.radius).toBe(12);
    expect(reopened.getView().scriptLines).toEqual([]);

    await reopened.executeCommand('clip off');
    await reopened.executeCommand('unset stick_radius');
    await reopened.executeCommand('color blue, chain A');
    await reopened.recallScene(reopened.getView().scenes[0].id);
    expect(clippingEquals(reopened.getView().clipping, { enabled: true, mode: 'slab', near: 5, far: 18 })).toBe(true);
    expect(reopened.getView().stickRadius).toBe(0.4);
    const objectId = domainOf(reopened).objects[0].id;
    const colors = [...(domainOf(reopened).colors.get(objectId) ?? new Map()).entries()];
    expect(colors.length).toBeGreaterThan(0);
    expect(colors.every(([, hex]) => hex === '#ff0000')).toBe(true);
  });
});
