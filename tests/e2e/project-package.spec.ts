import { expect, test, type Page } from '@playwright/test';
import { loadStructure, openApp } from './helpers';
import { readZipArchive, writeZipArchive } from '../../src/persistence/zipPackage';

const ES_PALETTE = 'red-white-blue';
const ES_RANGE_R = 5.5;

function makeEsGridInput() {
  const dims: [number, number, number] = [7, 6, 5];
  const values: number[] = [];
  for (let i = 0; i < dims[0] * dims[1] * dims[2]; i++) {
    values.push(Math.fround(Math.sin(i * 0.37) * 4.125 - 0.3));
  }
  return {
    formatVersion: 1 as const,
    origin: [-6, -5.5, -5] as [number, number, number],
    spacing: [1.4, 1.3, 1.5] as [number, number, number],
    dimensions: dims,
    units: 'kT/e' as const,
    values,
    structureFingerprint: 'unassigned',
    prepParams: { forcefield: 'AMBER', ph: 7, dropWater: true },
    solver: { name: 'APBS', version: '3.5.0', parameters: { method: 'mg-auto', pdie: 2, sdie: 78.54 } },
    createdAt: '2026-01-01T00:00:00.000Z',
    cacheKey: 'external:project-package-e2e',
    provenance: { generator: 'external-openDx-import' as const, dxSha256: 'abc123' },
  };
}

async function applyEsColoring(page: Page, palette = ES_PALETTE, rangeR = ES_RANGE_R) {
  const gridInput = makeEsGridInput();
  return page.evaluate(
    async ({ gridData, paletteId, r }) => {
      const url0 = '/src/stores/studioStore.ts';

      const storeMod: any = await import(url0);
      const session = storeMod.session;
      const grid = { ...gridData, values: new Float32Array(gridData.values) };
      const objectIds = [session.domain.objects[0].id];
      await session.applyElectrostaticsSurfaceTheme({
        grid,
        objectIds,
        paletteId,
        rangeR: r,
        sourceKind: 'external-dx',
      });
      const layers = Object.values(session.domain.surfaceColoring.layers || {}) as any[];
      const esLayer = layers.find((l) => l.kind === 'electrostatics');
      return esLayer?.fieldKey as string;
    },
    { gridData: gridInput, paletteId: palette, r: rangeR },
  );
}

async function openMenu(page: Page) {
  const menuItem = page.getByRole('menuitem', { name: 'Open project package…' });
  if (!(await menuItem.count()) || !(await menuItem.first().isVisible())) {
    await page.getByRole('button', { name: /^Open/ }).first().click();
  }
  await expect(page.getByRole('menuitem', { name: 'Open project package…' })).toBeVisible();
}

/** Summary computed inside the page from live domain + fieldRepository state. */
async function readFieldSummary(page: Page) {
  return page.evaluate(async () => {
const url0 = '/src/graphics/fields/fieldRepository.ts';
    const url1 = '/src/stores/studioStore.ts';

    const storeMod: any = await import(url1);
    const repoMod: any = await import(url0);
    const session = storeMod.session;
    const repo = repoMod.fieldRepository;
    const fnvHex = (bytes: Uint8Array): string => {
      let h = 0x811c9dc5 >>> 0;
      for (let i = 0; i < bytes.length; i++) {
        h ^= bytes[i]!;
        h = Math.imul(h, 0x01000193) >>> 0;
      }
      return h.toString(16).padStart(8, '0') + ':' + bytes.length;
    };
    const summarizeKey = (key: string) => {
      const sampler = repo.peekSampler(key);
      if (sampler) {
        return {
          kind: 'es',
          digest: fnvHex(new Uint8Array(sampler.grid.values.buffer, sampler.grid.values.byteOffset, sampler.grid.values.byteLength)),
          origin: [...sampler.grid.origin],
          spacing: [...sampler.grid.spacing],
          dims: [...sampler.grid.dimensions],
          samples: [
            sampler.sample(0.3, 0.2, -0.4),
            sampler.sample(1.2, 1.1, 0.5),
            sampler.sampleClamped(2.1, 0.7, 1.3),
          ],
        };
      }
      const field = repo.peekMlpField(key);
      if (field) {
        return {
          kind: 'mlp',
          digest: fnvHex(new Uint8Array(field.values.buffer, field.values.byteOffset, field.values.byteLength)),
          origin: [...field.origin],
          spacing: field.spacing,
          dims: [...field.dimensions],
        };
      }
      return { kind: 'missing' };
    };

    const coloringKeys = new Set<string>();
    const layerSummaries = (scState: any) => {
      if (!scState) return [];
      if (scState.kind === 'layers' && scState.layers) {
        return Object.entries(scState.layers)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([lid, l]: [string, any]) => {
            if (l.fieldKey) coloringKeys.add(l.fieldKey);
            return { layerId: lid, kind: l.kind, fieldKey: l.fieldKey ?? null, paletteId: l.paletteId ?? null, domain: l.domain ?? null, visible: l.visible ?? true };
          });
      }
      if (scState.fieldKey) coloringKeys.add(scState.fieldKey);
      return [{ kind: scState.kind, fieldKey: scState.fieldKey ?? null, paletteId: scState.paletteId ?? null, domain: scState.domain ?? null }];
    };
    const rootLayers = layerSummaries(session.domain.surfaceColoring);
    const scenesColoring = session.domain.scenes.map((sc: any) => ({
      name: sc.name,
      layers: layerSummaries(sc.surfaceColoring ?? sc.snapshot?.surfaceColoring ?? null),
    }));
    return {
      surfaceLayers: rootLayers,
      fieldReports: JSON.parse(JSON.stringify(session.domain.fieldReports ?? {})),
      scenes: scenesColoring,
      fields: [...coloringKeys].sort().map((key) => ({ key, summary: summarizeKey(key) })),
    };
  });
}

async function downloadPackageViaMenu(page: Page): Promise<Buffer> {
  await openMenu(page);
  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('menuitem', { name: 'Export project package…' }).click();
  const download = await downloadPromise;
  const streamPath = await download.path();
  expect(streamPath).toBeTruthy();
  const { readFileSync } = await import('node:fs');
  return readFileSync(streamPath!);
}

async function uploadPackageViaMenu(page: Page, buffer: Buffer, name = 'project.molstudio-package.zip') {
  await openMenu(page);
  const chooserPromise = page.waitForEvent('filechooser');
  await page.getByRole('menuitem', { name: 'Open project package…' }).click();
  const chooser = await chooserPromise;
  await chooser.setFiles({ name, mimeType: 'application/zip', buffer });
}

test.describe('portable project package (issue #67)', () => {
  test('AC1 + AC2: UI export deduplicates fields and restores ES + MLP offline in a clean browser context', async ({ browser }) => {
    test.setTimeout(180_000);
    const context1 = await browser.newContext();
    const page1 = await context1.newPage();
    try {
      await openApp(page1);
      await loadStructure(page1, '1hsg.pdb');

      const esKey = await applyEsColoring(page1);
      expect(esKey.startsWith('esg:')).toBe(true);
      // Verify ES legend renders before switching to MLP.
      await expect(page1.getByTestId('electrostatics-legend')).toBeVisible();
      await expect(page1.getByTestId('es-legend-min')).toHaveText('-5.5');
      await expect(page1.getByTestId('es-legend-max')).toHaveText('+5.5');
      await page1.evaluate(async () => {
        const url0 = '/src/stores/studioStore.ts';

        const storeMod: any = await import(url0);
        await storeMod.session.captureScene('ES scene');
      });

      // Enable MLP hydrophobicity through the real UI panel toggle.
      await page1.locator('[data-rail-tool="hydrophobicity-surface"]').first().click();
      await expect(page1.getByTestId('hydrophob-toggle')).toBeVisible();
      await page1.getByTestId('hydrophob-toggle').click();
      await expect(page1.getByTestId('hydrophobicity-legend')).toBeVisible({ timeout: 120_000 });
      await expect(page1.getByTestId('hydrophobicity-legend')).toHaveAttribute('data-scale-id', 'mlp');
      const mlpKey = await page1.evaluate(async () => {
        const url0 = '/src/stores/studioStore.ts';

        const storeMod: any = await import(url0);
        const layers = Object.values(storeMod.session.domain.surfaceColoring.layers || {}) as any[];
        const mlpLayer = layers.find((l) => l.kind === 'hydrophobicity' && l.fieldKey);
        return mlpLayer?.fieldKey as string;
      });
      expect(mlpKey.startsWith('mlp:')).toBe(true);
      await page1.evaluate(async () => {
        const url0 = '/src/stores/studioStore.ts';

        const storeMod: any = await import(url0);
        await storeMod.session.captureScene('MLP scene');
      });

      const before = await readFieldSummary(page1);
      expect(before.fields.map((f) => f.key)).toEqual([esKey, mlpKey].sort());
      expect(Object.keys(before.fieldReports)).toContain(esKey);

      // Export through the UI menu item.
      const pkgBuffer = await downloadPackageViaMenu(page1);
      expect(pkgBuffer.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))).toBe(true);

      // AC2: inspect archive — one binary per unique field despite view + 2 scenes.
      const zipEntries = await readZipArchive(new Uint8Array(pkgBuffer));
      const manifestEntry = zipEntries.find((e) => e.path === 'manifest.json')!;
      const manifest = JSON.parse(new TextDecoder().decode(manifestEntry.data));
      expect(manifest.format).toBe('molstudio-package');
      expect(manifest.version).toBe(1);
      expect(manifest.incomplete).toBe(false);
      expect(manifest.fields).toHaveLength(2);
      expect(Object.keys(manifest.entries).filter((p: string) => p.endsWith('.bin'))).toHaveLength(2);
      expect(Object.keys(manifest.entries).some((p) => p.startsWith('structures/'))).toBe(true);

      // Fresh browser context: empty IndexedDB, clean memory, offline, no solver POSTs.
      const context2 = await browser.newContext();
      const page2 = await context2.newPage();
      let postCount = 0;
      page2.on('request', (req) => {
        if (req.method() === 'POST') postCount++;
      });
      try {
        await openApp(page2);
        await context2.setOffline(true);

        await uploadPackageViaMenu(page2, pkgBuffer);
        await expect
          .poll(
            async () =>
              page2.evaluate(async (keys) => {
                const repoUrl = '/src/graphics/fields/fieldRepository.ts';
                const repoMod: any = await import(repoUrl);
                return keys.every((k) => repoMod.fieldRepository.has(k));
              }, [esKey, mlpKey]),
            { timeout: 60_000 },
          )
          .toBe(true);

        // Domain restored to the MLP view with legend visible.
        await expect(page2.getByTestId('hydrophobicity-legend')).toBeVisible({ timeout: 60_000 });
        await expect(page2.getByTestId('hydrophobicity-legend')).toHaveAttribute('data-palette', 'lipophilicity');
        const legendMin = await page1.getByTestId('hydrophob-legend-min').textContent();
        await expect(page2.getByTestId('hydrophob-legend-min')).toHaveText(legendMin!);
        await expect(page2.getByTestId('hydrophob-legend-max')).toHaveText(
          (await page1.getByTestId('hydrophob-legend-max').textContent())!,
        );

        const after = await readFieldSummary(page2);
        expect(after.surfaceLayers).toEqual(before.surfaceLayers);
        expect(after.fieldReports).toEqual(before.fieldReports);
        expect(after.scenes).toEqual(before.scenes);
        expect(after.fields).toEqual(before.fields);
        expect(after.fields.every((f) => f.summary.kind !== 'missing')).toBe(true);

        // ES legend appears when recalling the ES scene.
        await page2.evaluate(async () => {
          const storeUrl = '/src/stores/studioStore.ts';
          const storeMod: any = await import(storeUrl);
          const sc = storeMod.session.domain.scenes.find((s: any) => s.name === 'ES scene');
          await storeMod.session.recallScene(sc.id);
        });
        await expect(page2.getByTestId('electrostatics-legend')).toBeVisible({ timeout: 60_000 });
        await expect(page2.getByTestId('es-legend-min')).toHaveText('-5.5');
        await expect(page2.getByTestId('es-legend-max')).toHaveText('+5.5');

        // Neither solver nor any other network POST happened.
        expect(postCount).toBe(0);
      } finally {
        await context2.setOffline(false).catch(() => {});
        await context2.close();
      }
    } finally {
      await context1.close();
    }
  });

  test('openProjectFile routes .zip packages to package import (legacy Open project… menu item)', async ({ browser }) => {
    test.setTimeout(120_000);
    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      await openApp(page);
      await loadStructure(page, '1hsg.pdb');
      await applyEsColoring(page, 'blue-white-red', 3.25);
      const pkgBuffer = await downloadPackageViaMenu(page);

      // Open via the existing "Open project…" item with a .zip filename.
      await page.getByRole('button', { name: /^Open/ }).first().click();
      const chooserPromise = page.waitForEvent('filechooser');
      await page.getByRole('menuitem', { name: 'Open project…', exact: true }).click();
      const chooser = await chooserPromise;
      await chooser.setFiles({ name: 'routed.molstudio-package.zip', mimeType: 'application/zip', buffer: pkgBuffer });

      await expect(page.getByTestId('electrostatics-legend')).toBeVisible({ timeout: 60_000 });
      await expect(page.getByTestId('es-legend-min')).toHaveText('-3.25');
      await expect(page.getByTestId('es-legend-max')).toHaveText('+3.25');
    } finally {
      await context.close();
    }
  });

  test('AC3: corrupted packages rejected via UI naming specific resource and leave state/undo untouched', async ({ browser }) => {
    test.setTimeout(120_000);
    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      await openApp(page);
      await loadStructure(page, '1hsg.pdb');
      const esKey = await applyEsColoring(page);
      await page.evaluate(async () => {
        const url0 = '/src/stores/studioStore.ts';

        const storeMod: any = await import(url0);
        await storeMod.session.captureScene('Baseline');
        // Add one more undoable domain mutation so undo depth is non-trivial.
        await storeMod.session.recolorElectrostaticsSurfaceTheme({ paletteId: 'blue-white-red', rangeR: 4.25 });
      });

      const pkgBuffer = await downloadPackageViaMenu(page);
      const zipEntries = await readZipArchive(new Uint8Array(pkgBuffer));
      const manifest = JSON.parse(new TextDecoder().decode(zipEntries.find((e) => e.path === 'manifest.json')!.data));
      const fieldRec = manifest.fields.find((f: any) => f.fieldKey === esKey);
      expect(fieldRec).toBeTruthy();

      // Save pre-corruption reference markers directly in page memory.
      await page.evaluate(async () => {
        const url0 = '/src/stores/studioStore.ts';

        const storeMod: any = await import(url0);
        const session = storeMod.session;
        (window as any).__beforeDomain = session.domain;
        (window as any).__beforeUndoLen = session.undoStack.length;
        (window as any).__beforeRedoLen = session.redoStack.length;
        (window as any).__beforeColoring = JSON.stringify(session.domain.surfaceColoring);
        (window as any).__beforeScenesLen = session.domain.scenes.length;
      });

      const encoder = new TextEncoder();
      // (a) Truncated archive.
      const truncated = Buffer.from(pkgBuffer.subarray(0, pkgBuffer.length - 70));
      // (b) Flipped byte inside field .bin payload (valid ZIP structure, bad CRC32/SHA-256).
      const flipped = Uint8Array.from(pkgBuffer);
      const dv = new DataView(flipped.buffer);
      const nameBytes = encoder.encode(fieldRec.path);
      let pos = 0;
      let payloadOffset = -1;
      while (pos + 30 <= flipped.length && dv.getUint32(pos, true) === 0x04034b50) {
        const compSize = dv.getUint32(pos + 18, true);
        const nameLen = dv.getUint16(pos + 26, true);
        const extraLen = dv.getUint16(pos + 28, true);
        const nameMatch = nameLen === nameBytes.length && nameBytes.every((b, i) => flipped[pos + 30 + i] === b);
        if (nameMatch) {
          payloadOffset = pos + 30 + nameLen + extraLen;
          break;
        }
        pos += 30 + nameLen + extraLen + compSize;
      }
      expect(payloadOffset).toBeGreaterThan(0);
      flipped[payloadOffset + 5]! ^= 0x5a;
      // (c) Manifest with tampered dimensions (re-zipped so ZIP CRCs are valid).
      const badDimsManifest = structuredClone(manifest);
      badDimsManifest.fields.find((f: any) => f.fieldKey === esKey).dimensions = [99, 99, 99];
      const badDimsZip = writeZipArchive(
        zipEntries.map((e) => ({ path: e.path, data: e.path === 'manifest.json' ? encoder.encode(JSON.stringify(badDimsManifest)) : e.data })),
      );
      // (d) Field binary missing from archive.
      const missingBinZip = writeZipArchive(
        zipEntries.filter((e) => e.path !== fieldRec.path).map((e) => ({ path: e.path, data: e.data })),
      );

      const cases: Array<{ name: string; buffer: Buffer; expectFragment: string }> = [
        { name: 'truncated.molstudio-package.zip', buffer: truncated, expectFragment: 'current project unchanged' },
        { name: 'flipped.molstudio-package.zip', buffer: Buffer.from(flipped), expectFragment: esKey },
        { name: 'dims.molstudio-package.zip', buffer: Buffer.from(badDimsZip), expectFragment: esKey },
        { name: 'missing.molstudio-package.zip', buffer: Buffer.from(missingBinZip), expectFragment: fieldRec.path },
      ];

      for (const c of cases) {
        await openMenu(page);
        await page.getByTestId('project-package-input').setInputFiles({ name: c.name, mimeType: 'application/zip', buffer: c.buffer });
        await expect
          .poll(async () => (await page.locator('.ms-toast--error').allInnerTexts()).join(' | '))
          .toContain(c.expectFragment);
      }

      const stateCheck = await page.evaluate(async (targetKey) => {
const url0 = '/src/graphics/fields/fieldRepository.ts';
        const url1 = '/src/stores/studioStore.ts';

        const storeMod: any = await import(url1);
        const session = storeMod.session;
        return {
          sameDomainRef: session.domain === (window as any).__beforeDomain,
          sameUndo: session.undoStack.length === (window as any).__beforeUndoLen,
          sameRedo: session.redoStack.length === (window as any).__beforeRedoLen,
          sameColoring: JSON.stringify(session.domain.surfaceColoring) === (window as any).__beforeColoring,
          sameScenesLen: session.domain.scenes.length === (window as any).__beforeScenesLen,
          fieldStillPresent: (await import(url0)).fieldRepository.has(targetKey),
        };
      }, esKey);
      expect(stateCheck).toEqual({
        sameDomainRef: true,
        sameUndo: true,
        sameRedo: true,
        sameColoring: true,
        sameScenesLen: true,
        fieldStillPresent: true,
      });
    } finally {
      await context.close();
    }
  });

  test('AC4 + preflight: legacy JSON shows missing-field banner; incomplete export offers cancel/recompute/incomplete', async ({ browser }) => {
    test.setTimeout(120_000);
    const context1 = await browser.newContext();
    const page1 = await context1.newPage();
    try {
      await openApp(page1);
      await loadStructure(page1, '1hsg.pdb');
      const esKey = await applyEsColoring(page1);
      const legacyJson = await page1.evaluate(async () => {
        const url0 = '/src/stores/studioStore.ts';

        const storeMod: any = await import(url0);
        return storeMod.session.serializeCurrentProjectJson().json;
      });

      // Legacy JSON in another browser with empty IndexedDB -> missing recovery banner.
      const context2 = await browser.newContext();
      const page2 = await context2.newPage();
      try {
        await openApp(page2);
        await page2.getByRole('button', { name: /^Open/ }).first().click();
        const chooserPromise = page2.waitForEvent('filechooser');
        await page2.getByRole('menuitem', { name: 'Open project…', exact: true }).click();
        const chooser = await chooserPromise;
        await chooser.setFiles({ name: 'legacy.molstudio.json', mimeType: 'application/json', buffer: Buffer.from(legacyJson) });

        await expect
          .poll(async () =>
            page2.evaluate(async (key) => {
              const storeUrl = '/src/stores/studioStore.ts';
              const mod: any = await import(storeUrl);
              return Object.values(mod.session.domain.surfaceColoring?.layers || {}).some((l: any) => l.kind === 'electrostatics' && l.fieldKey === key);
            }, esKey),
          )
          .toBe(true);
        const esPanel = page2.locator('section[data-tool-panel="electrostatics-surface"]');
        if (!(await esPanel.isVisible().catch(() => false))) {
          await page2.locator('[data-rail-tool="electrostatics-surface"]').first().click();
        }
        await expect(page2.getByTestId('es-cache-status')).toBeVisible({ timeout: 30_000 });
        await expect(page2.getByTestId('es-cache-status')).toHaveAttribute('data-state', 'missing');
      } finally {
        await context2.close();
      }

      // Drop ES field from memory and IndexedDB on page1 to force export preflight.
      await page1.evaluate(async (key) => {
        const repoUrl = '/src/graphics/fields/fieldRepository.ts';
        const gridsUrl = '/src/persistence/surfaceGrids.ts';
        const repoMod: any = await import(repoUrl);
        const gridMod: any = await import(gridsUrl);
        repoMod.fieldRepository.invalidate(key);
        await gridMod.deleteEsGridFromCache(key);
      }, esKey);

      // Export via menu -> preflight modal lists the missing resource.
      await openMenu(page1);
      await page1.getByRole('menuitem', { name: 'Export project package…' }).click();
      await expect(page1.getByTestId('package-export-preflight')).toBeVisible();
      await expect(page1.getByTestId('package-missing-item')).toContainText(esKey);

      // Cancel closes without download.
      await page1.getByRole('button', { name: 'Cancel', exact: true }).click();
      await expect(page1.getByTestId('package-export-preflight')).toHaveCount(0);

      // Reopen -> Recompute fails to resolve ES without solver -> inline error, no silent partial download.
      await openMenu(page1);
      await page1.getByRole('menuitem', { name: 'Export project package…' }).click();
      await expect(page1.getByTestId('package-export-preflight')).toBeVisible();
      await page1.getByTestId('package-recompute-export').click();
      await expect(page1.getByTestId('package-export-error')).toBeVisible();
      await expect(page1.getByTestId('package-export-preflight')).toBeVisible();

      // Export incomplete anyway -> downloads marked incomplete package with missingResources.
      const dlPromise = page1.waitForEvent('download');
      await page1.getByTestId('package-export-incomplete').click();
      const dl = await dlPromise;
      const dlPath = await dl.path();
      const { readFileSync } = await import('node:fs');
      const incompleteBuf = readFileSync(dlPath!);
      await expect(page1.getByTestId('package-export-preflight')).toHaveCount(0);

      const entries = await readZipArchive(new Uint8Array(incompleteBuf));
      const manifest = JSON.parse(new TextDecoder().decode(entries.find((e) => e.path === 'manifest.json')!.data));
      expect(manifest.incomplete).toBe(true);
      expect(manifest.missingResources.map((m: any) => m.fieldKey)).toEqual([esKey]);

      // Importing that marked-incomplete package succeeds and flags the missing field.
      await uploadPackageViaMenu(page1, incompleteBuf);
      await expect
        .poll(async () =>
          page1.evaluate(async (key) => {
            const storeUrl = '/src/stores/studioStore.ts';
            const mod: any = await import(storeUrl);
            return Object.values(mod.session.domain.surfaceColoring?.layers || {}).some((l: any) => l.kind === 'electrostatics' && l.fieldKey === key);
          }, esKey),
        )
        .toBe(true);
      const esPanel1 = page1.locator('section[data-tool-panel="electrostatics-surface"]');
      if (!(await esPanel1.isVisible().catch(() => false))) {
        await page1.locator('[data-rail-tool="electrostatics-surface"]').first().click();
      }
      await expect(page1.getByTestId('es-cache-status')).toBeVisible({ timeout: 30_000 });
      await expect(page1.getByTestId('es-cache-status')).toHaveAttribute('data-state', 'missing');
    } finally {
      await context1.close();
    }
  });
});
