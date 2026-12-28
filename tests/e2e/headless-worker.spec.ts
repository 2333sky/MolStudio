import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test } from '@playwright/test';

const HSG_PDB_NO_SS = readFileSync(resolve(process.cwd(), 'tests/e2e/fixtures/1hsg.pdb'), 'utf8')
  .split('\n')
  .filter((line) => !line.startsWith('HELIX') && !line.startsWith('SHEET'))
  .join('\n');

test.describe('Headless compute Web Worker (real Chromium Worker)', () => {
  test('worker output deep-equals synchronous loadHeadlessStructure and NCI', async ({ page }) => {
    const workerUrls: string[] = [];
    page.on('worker', (w) => workerUrls.push(w.url()));

    await page.goto('/');
    const result = await page.evaluate(async (sourceText) => {
      const { HeadlessComputeClient } = await import(
        /* @vite-ignore */ ['/src', 'engine', 'headlessComputeClient.ts'].join('/')
      );
      const core = await import(/* @vite-ignore */ ['/src', 'engine', 'molstarCore.ts'].join('/'));
      const client = new HeadlessComputeClient();
      try {
        const canUseWorker = client.canUseWorker();
        const workerLoad = await client.load('hsg', 'pdb', sourceText, 'sig-1', { includeTable: true });
        const workerNci = await client.interactions(
          [{ objectId: 'hsg', format: 'pdb', sourceText, signature: 'sig-1' }],
          new Map([
            [
              'hsg',
              new Set((workerLoad.table?.atoms ?? []).filter((a: { resn: string }) => a.resn === 'MK1').map((a: { key: string }) => a.key)),
            ],
          ]),
          5,
        );
        const syncRec = await core.loadHeadlessStructure('hsg', 'pdb', sourceText);
        const mk1Keys = syncRec.table.atoms.filter((a: { resn: string }) => a.resn === 'MK1').map((a: { key: string }) => a.key);
        const syncNci = await core.computeHeadlessInteractions(
          new Map([['hsg', syncRec]]),
          new Map([['hsg', new Set(mk1Keys)]]),
          5,
        );
        return {
          canUseWorker,
          workerAnsweredOnWorker: workerLoad.inlineRecord === undefined,
          workerTable: workerLoad.table,
          syncTable: syncRec.table,
          workerHints: [...workerLoad.valenceHints.entries()].sort((a, b) => a[0].localeCompare(b[0])),
          syncHints: [...syncRec.valenceHints.entries()].sort((a, b) => a[0].localeCompare(b[0])),
          workerSs: (workerLoad.table?.atoms ?? []).map((a: { ss: string }) => a.ss),
          syncSs: syncRec.table.atoms.map((a: { ss: string }) => a.ss),
          workerNci,
          syncNci,
          pendingCount: client.pendingCount(),
          stillUsesWorker: client.canUseWorker(),
        };
      } finally {
        client.dispose();
      }
    }, HSG_PDB_NO_SS);

    expect(result.canUseWorker).toBe(true);
    expect(result.workerAnsweredOnWorker).toBe(true);
    expect(result.stillUsesWorker).toBe(true);
    expect(result.pendingCount).toBe(0);
    expect(workerUrls.some((u) => u.includes('headlessCompute.worker'))).toBe(true);

    expect(result.workerSs).toEqual(result.syncSs);
    expect(result.workerSs).toContain('H');
    expect(result.workerTable).toEqual(result.syncTable);
    expect(result.workerHints).toEqual(result.syncHints);
    expect(result.workerNci.length).toBeGreaterThan(0);
    expect(result.workerNci).toEqual(result.syncNci);
  });

  test('session headless scheduling uses the worker and matches forced-inline session results', async ({ page }) => {
    await page.goto('/');
    const out = await page.evaluate(async (sourceText) => {
      const { headlessComputeClient } = await import(
        /* @vite-ignore */ ['/src', 'engine', 'headlessComputeClient.ts'].join('/')
      );
      const { StudioSession } = await import(/* @vite-ignore */ ['/src', 'stores', 'session.ts'].join('/'));

      const postedTypes: string[] = [];
      const runSession = async (mode: 'worker' | 'inline') => {
        if (mode === 'inline') {
          headlessComputeClient.setWorkerForTests(null);
        } else {
          headlessComputeClient.setWorkerForTests(undefined);
          headlessComputeClient.canUseWorker();
          const internal = (headlessComputeClient as unknown as { worker: { postMessage(m: { type: string }): void } | null }).worker;
          const origPost = internal!.postMessage.bind(internal);
          internal!.postMessage = (msg) => {
            postedTypes.push(msg.type);
            origPost(msg);
          };
        }
        const session = new StudioSession();
        const opened = await session.openPdbText(sourceText, 'hsg');
        const nci = await session.executeCommand('interactions resn MK1, 5');
        const hAdd = await session.executeCommand('h_add');
        const domain = (session as unknown as { domain: { results: Array<{ rows: Array<{ values: Record<string, unknown> }> }>; objects: Array<{ atoms: Array<{ key: string; x: number; y: number; z: number }> }> } }).domain;
        const rows = domain.results.at(-1)?.rows.map((r) => r.values) ?? [];
        const atoms = domain.objects.flatMap((o) => o.atoms.map((a) => `${a.key}:${a.x.toFixed(4)},${a.y.toFixed(4)},${a.z.toFixed(4)}`));
        return { opened: opened.status, nci: nci.status, hAdd: hAdd.status, rows, atoms };
      };

      try {
        const inline = await runSession('inline');
        const worker = await runSession('worker');
        return { inline, worker, postedTypes, pendingAfter: headlessComputeClient.pendingCount(), stillWorker: headlessComputeClient.canUseWorker() };
      } finally {
        headlessComputeClient.setWorkerForTests(undefined);
        headlessComputeClient.dispose();
      }
    }, HSG_PDB_NO_SS);

    expect(out.worker.opened).toBe('ok');
    expect(out.worker.nci).toBe('ok');
    expect(out.worker.hAdd).toBe('ok');
    expect(out.worker.rows.length).toBeGreaterThan(0);
    expect(out.worker.rows).toEqual(out.inline.rows);
    expect(out.worker.atoms).toEqual(out.inline.atoms);
    expect(out.postedTypes).toContain('headless-interactions');
    expect(out.postedTypes).toContain('headless-load');
    expect(out.pendingAfter).toBe(0);
    expect(out.stillWorker).toBe(true);
  });
});
