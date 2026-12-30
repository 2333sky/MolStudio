import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { computeInteractions } from 'molstar/lib/mol-model-props/computed/interactions/interactions.js';
import { AssetManager } from 'molstar/lib/mol-util/assets.js';
import { SyncRuntimeContext } from 'molstar/lib/mol-task/execution/synchronous.js';
import {
  buildInteractionProviders,
  collectObjectInteractions,
  computeHeadlessInteractions,
  computeTargetedInteractions,
  loadHeadlessStructure,
  targetUnitIdsForKeys,
  type HeadlessLoadedStructure,
} from '@/engine/molstarCore';

// ---------------------------------------------------------------------------
// Targeted NCI (ligand-unit-focused) equivalence with Mol* computeInteractions
// and fallback guard tests. Uses real committed multi-chain/metal/ligand fixtures.
// ---------------------------------------------------------------------------

function ctx(assetManager = new AssetManager()) {
  return { runtime: SyncRuntimeContext, assetManager } as any;
}

async function fullReference(
  objId: string,
  loaded: HeadlessLoadedStructure,
  ligandKeys: Set<string>,
  providers: Record<string, { name: 'on' | 'off'; params: Record<string, unknown> }>,
  assetManager = new AssetManager(),
) {
  const interactions = await computeInteractions(
    ctx(assetManager),
    loaded.structure,
    { providers } as any,
  );
  return collectObjectInteractions(
    objId,
    loaded.structure.units,
    loaded.atomsByUnit,
    loaded.posByKey,
    interactions as any,
    ligandKeys,
  );
}

async function targetedCollected(
  objId: string,
  loaded: HeadlessLoadedStructure,
  ligandKeys: Set<string>,
  providers: Record<string, { name: 'on' | 'off'; params: Record<string, unknown> }>,
  assetManager = new AssetManager(),
) {
  const targetUnitIds = targetUnitIdsForKeys(loaded.atomsByUnit, ligandKeys);
  expect(targetUnitIds.size).toBeGreaterThan(0);
  const targeted = await computeTargetedInteractions(
    ctx(assetManager),
    loaded.structure,
    { providers } as any,
    targetUnitIds,
  );
  expect(targeted).not.toBeNull();
  return collectObjectInteractions(
    objId,
    loaded.structure.units,
    loaded.atomsByUnit,
    loaded.posByKey,
    targeted as any,
    ligandKeys,
  );
}

describe('computeTargetedInteractions equivalence with full Mol* computeInteractions', () => {
  it('1hsg MK1 ligand: full and partial atom selections (cold and warm feature cache)', async () => {
    const text = readFileSync(resolve(process.cwd(), 'tests/e2e/fixtures/1hsg.pdb'), 'utf8');
    const loaded = await loadHeadlessStructure('hsg', 'pdb', text);
    const mk1 = loaded.table.atoms.filter((a) => a.resn === 'MK1').map((a) => a.key);
    expect(mk1.length).toBeGreaterThan(10);
    const providers = buildInteractionProviders(4.5);
    const assetManager = new AssetManager();

    // Full ligand selection, cold feature cache.
    const fullLig = new Set(mk1);
    expect(await targetedCollected('hsg', loaded, fullLig, providers, assetManager)).toEqual(
      await fullReference('hsg', loaded, fullLig, providers, assetManager),
    );

    // Warm feature cache already populated by fullReference above.
    const partialLig = new Set(mk1.filter((_, i) => i % 2 === 0));
    const targetedWarm = await targetedCollected('hsg', loaded, partialLig, providers, assetManager);
    expect(targetedWarm).toEqual(await fullReference('hsg', loaded, partialLig, providers, assetManager));
    expect(targetedWarm.length).toBeGreaterThan(0);
  });

  it('partial feature selection marks partialFeatureMatch equivalently when a feature is split', async () => {
    const text = readFileSync(resolve(process.cwd(), 'tests/e2e/fixtures/1hsg.pdb'), 'utf8');
    const loaded = await loadHeadlessStructure('hsg', 'pdb', text);
    const mk1 = loaded.table.atoms.filter((a) => a.resn === 'MK1').map((a) => a.key);
    const providers = buildInteractionProviders(4.5);
    const full = await fullReference('hsg', loaded, new Set(mk1), providers);
    // Protein partner aromatic rings are multi-atom features on the partner side.
    // Select just one atom of such a ring and treat that chain as the target side.
    const ringContact = full.find((r) => (r.partnerFeatureKeys?.length ?? 0) > 1);
    expect(ringContact).toBeDefined();
    const partial = new Set([ringContact!.partnerFeatureKeys![0]!]);
    const t = await targetedCollected('hsg', loaded, partial, providers);
    expect(t).toEqual(await fullReference('hsg', loaded, partial, providers));
    expect(t.some((r) => r.partialFeatureMatch)).toBe(true);
  });

  it('4hhb heme ligands: multi-unit ligand targets, single heme, and restricted provider subset', async () => {
    const text = readFileSync(resolve(process.cwd(), 'tests/fixtures/selection/4hhb.pdb'), 'utf8');
    const loaded = await loadHeadlessStructure('hhb', 'pdb', text);
    const hem = loaded.table.atoms.filter((a) => a.resn === 'HEM');
    expect(hem.length).toBeGreaterThan(50);
    const byResidue = new Map<string, string[]>();
    for (const a of hem) {
      const k = `${a.chain}:${a.resi}`;
      byResidue.set(k, [...(byResidue.get(k) ?? []), a.key]);
    }
    const firstResidue = byResidue.values().next().value!;

    for (const ligandKeys of [new Set(hem.map((a) => a.key)), new Set(firstResidue)]) {
      for (const providers of [
        buildInteractionProviders(4.0),
        buildInteractionProviders(3.5),
      ]) {
        expect(await targetedCollected('hhb', loaded, ligandKeys, providers)).toEqual(
          await fullReference('hhb', loaded, ligandKeys, providers),
        );
      }

      const subset: Record<string, { name: 'on' | 'off'; params: Record<string, unknown> }> = {};
      const defaults = buildInteractionProviders(4.5);
      for (const [key, val] of Object.entries(defaults)) {
        subset[key] = key === 'hydrogen-bonds' || key === 'ionic' || key === 'pi-stacking'
          ? val
          : { name: 'off', params: {} };
      }
      expect(await targetedCollected('hhb', loaded, ligandKeys, subset)).toEqual(
        await fullReference('hhb', loaded, ligandKeys, subset),
      );
    }
  });

  it('1ca2 ZN metal coordination and covpl ligand: typed coordination contacts match', async () => {
    const cif = readFileSync(resolve(process.cwd(), 'tests/fixtures/scientific/1ca2.cif'), 'utf8');
    const ca2 = await loadHeadlessStructure('ca2', 'mmcif', cif);
    const zn = new Set(ca2.table.atoms.filter((a) => a.elem.toUpperCase() === 'ZN').map((a) => a.key));
    expect(zn.size).toBeGreaterThan(0);
    const znRes = await targetedCollected('ca2', ca2, zn, buildInteractionProviders(4.5));
    expect(znRes).toEqual(await fullReference('ca2', ca2, zn, buildInteractionProviders(4.5)));
    expect(znRes.length).toBeGreaterThan(0);
    expect(znRes.some((r) => r.category === 'Metal Coordination')).toBe(true);

    const covText = readFileSync(resolve(process.cwd(), 'tests/fixtures/covalent/covpl.cif'), 'utf8');
    const cov = await loadHeadlessStructure('cov', 'mmcif', covText);
    const organic = new Set(cov.table.atoms.filter((a) => a.isOrganic).map((a) => a.key));
    expect(organic.size).toBeGreaterThan(0);
    expect(await targetedCollected('cov', cov, organic, buildInteractionProviders(4.5))).toEqual(
      await fullReference('cov', cov, organic, buildInteractionProviders(4.5)),
    );
  });

  it('targeted path leaves complete Mol* unitsContacts/unitsFeatures and shares Mol* transient feature cache', async () => {
    const text = readFileSync(resolve(process.cwd(), 'tests/e2e/fixtures/1hsg.pdb'), 'utf8');
    const loaded = await loadHeadlessStructure('hsg-cache', 'pdb', text);
    const ligandKeys = new Set(loaded.table.atoms.filter((a) => a.resn === 'MK1').map((a) => a.key));
    const targetUnitIds = targetUnitIdsForKeys(loaded.atomsByUnit, ligandKeys);
    const providers = buildInteractionProviders(4.5);
    const assetManager = new AssetManager();

    const targeted = await computeTargetedInteractions(
      ctx(assetManager),
      loaded.structure,
      { providers } as any,
      targetUnitIds,
    );
    expect(targeted).not.toBeNull();
    const featureCacheKeys = loaded.structure.units.map((u) =>
      Array.from(u.transientCache.keys()).filter((k) => String(k).startsWith('features-')),
    );
    expect(featureCacheKeys.some((keys) => keys.length > 0)).toBe(true);

    // A subsequent unfiltered computeInteractions reuses the same transient feature
    // cache entries and yields identical contact counts per unit.
    const full = await computeInteractions(
      ctx(assetManager),
      loaded.structure,
      { providers } as any,
    );
    expect(targeted!.unitsFeatures.size).toBe(full.unitsFeatures.size);
    expect(targeted!.unitsContacts.size).toBe(full.unitsContacts.size);
    expect(targeted!.contacts.edgeCount).toBeLessThanOrEqual(full.contacts.edgeCount);
    for (const unit of loaded.structure.units) {
      expect(targeted!.unitsFeatures.get(unit.id)).toBe(full.unitsFeatures.get(unit.id));
      expect(targeted!.unitsContacts.get(unit.id)).toStrictEqual(full.unitsContacts.get(unit.id));
    }
  });

  it('targetUnitIdsForKeys maps keys to the units containing them and ignores unknown keys', async () => {
    const text = readFileSync(resolve(process.cwd(), 'tests/fixtures/selection/4hhb.pdb'), 'utf8');
    const loaded = await loadHeadlessStructure('hhb', 'pdb', text);
    const chainAKeys = loaded.table.atoms.filter((a) => a.chain === 'A').map((a) => a.key);
    const ids = targetUnitIdsForKeys(loaded.atomsByUnit, new Set([chainAKeys[0]!, 'nonexistent:key']));
    expect(ids.size).toBeGreaterThanOrEqual(1);
    for (const [unit, keys] of loaded.atomsByUnit) {
      const overlaps = keys.some((k) => chainAKeys.slice(0, 1).includes(k));
      if (overlaps) expect(ids.has(unit.id)).toBe(true);
    }
    expect(targetUnitIdsForKeys(loaded.atomsByUnit, new Set()).size).toBe(0);
  });

  it('computeHeadlessInteractions across multiple objects equals full computeInteractions', async () => {
    const hsg = await loadHeadlessStructure(
      'hsg',
      'pdb',
      readFileSync(resolve(process.cwd(), 'tests/e2e/fixtures/1hsg.pdb'), 'utf8'),
    );
    const hhb = await loadHeadlessStructure(
      'hhb',
      'pdb',
      readFileSync(resolve(process.cwd(), 'tests/fixtures/selection/4hhb.pdb'), 'utf8'),
    );
    const loaded = new Map<string, HeadlessLoadedStructure>([
      ['hsg', hsg],
      ['hhb', hhb],
    ]);
    const ligand = new Map<string, ReadonlySet<string>>([
      ['hsg', new Set(hsg.table.atoms.filter((a) => a.resn === 'MK1').map((a) => a.key))],
      ['hhb', new Set(hhb.table.atoms.filter((a) => a.resn === 'HEM' && a.chain === 'A').map((a) => a.key))],
      ['missing', new Set(['k'])],
      ['empty', new Set()],
    ]);
    const got = await computeHeadlessInteractions(loaded, ligand, 4.2);

    const providers = buildInteractionProviders(4.2);
    const ref: any[] = [];
    for (const [objId, keys] of ligand) {
      const record = loaded.get(objId);
      if (!record || keys.size === 0) continue;
      ref.push(...(await fullReference(objId, record, new Set(keys), providers)));
    }
    const byJson = (a: unknown, b: unknown) =>
      JSON.stringify(a).localeCompare(JSON.stringify(b));
    expect([...got].sort(byJson)).toEqual([...ref].sort(byJson));
    expect(got.length).toBeGreaterThan(0);
  });
});

describe('computeTargetedInteractions fallback guards', () => {
  it('returns null when equivalence cannot be guaranteed and callers fall back safely', async () => {
    const text = readFileSync(resolve(process.cwd(), 'tests/e2e/fixtures/1hsg.pdb'), 'utf8');
    const loaded = await loadHeadlessStructure('hsg', 'pdb', text);
    const ligand = new Set(loaded.table.atoms.filter((a) => a.resn === 'MK1').map((a) => a.key));
    const targetUnitIds = targetUnitIdsForKeys(loaded.atomsByUnit, ligand);
    const base = buildInteractionProviders(4.5);

    // Empty target units.
    expect(await computeTargetedInteractions(ctx(), loaded.structure, { providers: base } as any, new Set())).toBeNull();

    // Weak hydrogen bonds enabled (use PD defaults from ContactProviderParams).
    const { ContactProviderParams } = await import('molstar/lib/mol-model-props/computed/interactions/interactions.js');
    const weakOn = structuredClone(base);
    weakOn['weak-hydrogen-bonds'] = {
      name: 'on',
      params: (ContactProviderParams as any)['weak-hydrogen-bonds'].map('on').defaultValue,
    };
    expect(
      await computeTargetedInteractions(ctx(), loaded.structure, { providers: weakOn } as any, targetUnitIds),
    ).toBeNull();

    // Water bridges enabled.
    const bridgesOn = {
      bridges: { 'water-bridges': { name: 'on', params: {} } },
      providers: base,
    };
    expect(
      await computeTargetedInteractions(ctx(), loaded.structure, bridgesOn as any, targetUnitIds),
    ).toBeNull();

    // Missing provider key.
    const missingKey = structuredClone(base);
    delete (missingKey as any).hydrophobic;
    expect(
      await computeTargetedInteractions(ctx(), loaded.structure, { providers: missingKey } as any, targetUnitIds),
    ).toBeNull();

    // Missing contacts group.
    expect(
      await computeTargetedInteractions(
        ctx(),
        loaded.structure,
        { providers: base, contacts: undefined } as any,
        targetUnitIds,
      ),
    ).toBeNull();

    // Fallback output with weak-hydrogen-bonds on (via full computeInteractions) is still well-defined.
    const fullWeak = await fullReference('hsg', loaded, ligand, weakOn);
    expect(fullWeak.length).toBeGreaterThan(0);
  });
});
