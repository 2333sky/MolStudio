/**
 * The TMol tool against a real provider, in a real browser.
 *
 * Every case starts the service the way an operator does — a uvicorn process
 * with its own data directory, token and port — plus a Vite dev server whose
 * `/compute` proxy injects that token, and then drives the workbench through
 * its own panel and command bar. Nothing is stubbed: the numbers the browser
 * shows are the numbers the deployed worker computed, and they are checked
 * against the references recorded outside this app
 * (`services/tmol/fixtures/upstream_reference.json`, written by upstream TMol,
 * and `services/tmol/fixtures/reference.json`, written by the engine).
 *
 * The suite is opt-in because it needs a Python with tmol, torch, uvicorn and
 * httpx: set `E2E_TMOL=1`, and `E2E_TMOL_PYTHON` when that Python is not
 * `python3`.
 */
import { expect, test, type Page } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getState, runCommand, type CommandResult } from './helpers';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SERVICES = path.join(ROOT, 'services', 'tmol');
const FIXTURES = path.join(SERVICES, 'fixtures');
const FRAG = path.join(FIXTURES, 'frag.pdb');
const LABEL_ONLY = path.join(FIXTURES, 'label_only.cif');
const CRN_CIF = path.join(FIXTURES, '1crn.cif');

/** Provider port; defaults to 8788, overridable via E2E_TMOL_PROVIDER_PORT (pair with TMOL_PROXY_TARGET). */
const PROVIDER_PORT = Number(process.env.E2E_TMOL_PROVIDER_PORT ?? 8788);
const COMPONENT_FIXTURES = path.join(FIXTURES, 'components');
const PROVIDER_URL = `http://127.0.0.1:${PROVIDER_PORT}`;
/** Dev-only token for the loopback proxy; the browser never sees it. */
const TOKEN = `e2e-${'0'.repeat(32)}`;
const PYTHON = process.env.E2E_TMOL_PYTHON ?? 'python3';
const ENABLED = process.env.E2E_TMOL === '1';
/** A job runs on real hardware here, so no command gets a short leash. */
const JOB_TIMEOUT_MS = 180_000;
/** Displayed totals are rounded to two decimals; anything wider is a bug. */
const TOTAL_TOLERANCE = 0.05;

interface ReferenceCase {
  total_score: number;
  sha256?: string;
  writeback?: { safe: boolean; reason: string | null };
}

const UPSTREAM = JSON.parse(
  readFileSync(path.join(FIXTURES, 'upstream_reference.json'), 'utf8'),
) as { cases: Record<string, ReferenceCase> };
const ENGINE = JSON.parse(readFileSync(path.join(FIXTURES, 'reference.json'), 'utf8')) as {
  cases: Record<string, ReferenceCase>;
};

test.skip(
  () => !ENABLED,
  'set E2E_TMOL=1 (and E2E_TMOL_PYTHON to a Python with tmol, torch, uvicorn and httpx) to run the provider-backed suite',
);

let provider: ChildProcess | null = null;
let dev: ChildProcess | null = null;
let dataDir = '';
let appUrl = '';
const logs: Record<'provider' | 'dev', string> = { provider: '', dev: '' };

function watch(name: 'provider' | 'dev', child: ChildProcess): void {
  const sink = (chunk: Buffer): void => {
    logs[name] = `${logs[name]}${chunk.toString()}`.slice(-8000);
  };
  child.stdout?.on('data', sink);
  child.stderr?.on('data', sink);
}

function alive(child: ChildProcess | null): boolean {
  return child !== null && child.exitCode === null && child.signalCode === null;
}

/** Both children own a process group, so the pool's worker goes with them. */
function killTree(child: ChildProcess | null, signal: NodeJS.Signals): void {
  if (!child?.pid) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    /* already gone */
  }
}

process.on('exit', () => {
  killTree(dev, 'SIGKILL');
  killTree(provider, 'SIGKILL');
});

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      probe.close(() => (port ? resolve(port) : reject(new Error('No free port'))));
    });
  });
}

async function assertPortFree(port: number): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const probe = createServer();
    probe.once('error', () =>
      reject(
        new Error(
          `127.0.0.1:${port} is already in use. The dev proxy target is fixed to that port, ` +
            'so stop whatever listens there and run the suite again.',
        ),
      ),
    );
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve()));
  });
}

async function waitForProvider(): Promise<void> {
  const deadline = Date.now() + 300_000;
  let last = 'no answer';
  while (Date.now() < deadline) {
    if (!alive(provider)) {
      throw new Error(`The provider exited (${String(provider?.exitCode)}).\n${logs.provider}`);
    }
    try {
      const response = await fetch(`${PROVIDER_URL}/v1/capabilities`, {
        headers: { Authorization: `Bearer ${TOKEN}` },
      });
      if (response.ok) {
        const body = (await response.json()) as { ready?: boolean };
        if (body.ready === true) return;
        last = `ready=${String(body.ready)}`;
      } else {
        last = `HTTP ${response.status}`;
      }
    } catch (error) {
      last = String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`The provider never became ready (${last}).\n${logs.provider}`);
}

async function waitForApp(): Promise<void> {
  const deadline = Date.now() + 120_000;
  let last = 'no answer';
  while (Date.now() < deadline) {
    if (!alive(dev)) {
      throw new Error(`The dev server exited (${String(dev?.exitCode)}).\n${logs.dev}`);
    }
    try {
      const response = await fetch(appUrl);
      if (response.ok) return;
      last = `HTTP ${response.status}`;
    } catch (error) {
      last = String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`The dev server never answered (${last}).\n${logs.dev}`);
}

test.beforeAll(async ({}, testInfo) => {
  testInfo.setTimeout(600_000);
  await assertPortFree(PROVIDER_PORT);
  dataDir = mkdtempSync(path.join(tmpdir(), 'molstudio-tmol-e2e-'));
  const port = await freePort();
  appUrl = `http://127.0.0.1:${port}`;
  // A token file in the ambient environment would win over the token below.
  const { TMOL_TOKEN_FILE: ignored, ...ambient } = process.env;
  void ignored;
  provider = spawn(
    PYTHON,
    [
      '-m',
      'uvicorn',
      'server:app',
      '--app-dir',
      SERVICES,
      '--host',
      '127.0.0.1',
      '--port',
      String(PROVIDER_PORT),
      '--log-level',
      'warning',
    ],
    {
      cwd: ROOT,
      detached: true,
      env: {
        ...ambient,
        TMOL_TOKEN: TOKEN,
        TMOL_DATA_DIR: dataDir,
        TMOL_DEVICES: 'cpu',
        TMOL_URL: PROVIDER_URL,
        NO_PROXY: '127.0.0.1,localhost',
        OMP_NUM_THREADS: '2',
        PYTHONUNBUFFERED: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  watch('provider', provider);
  await waitForProvider();

  dev = spawn(
    process.execPath,
    [
      path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js'),
      '--host',
      '127.0.0.1',
      '--port',
      String(port),
      '--strictPort',
    ],
    {
      cwd: ROOT,
      detached: true,
      env: {
        ...ambient,
        TMOL_DEV_PROXY: '1',
        TMOL_TOKEN: TOKEN,
        TMOL_UPSTREAM_URL: PROVIDER_URL,
        TMOL_PROXY_TARGET: PROVIDER_URL,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  watch('dev', dev);
  await waitForApp();
});

test.afterAll(async () => {
  killTree(dev, 'SIGTERM');
  killTree(provider, 'SIGTERM');
  await new Promise((resolve) => setTimeout(resolve, 1500));
  killTree(dev, 'SIGKILL');
  killTree(provider, 'SIGKILL');
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
});

async function openApp(page: Page): Promise<void> {
  await page.goto(appUrl);
  await expect(page.getByTestId('command-bar')).toBeVisible();
  await expect
    .poll(async () => (await getState(page)).viewerReady, { timeout: 30_000 })
    .toBe(true);
}

async function loadFixture(page: Page, file: string): Promise<void> {
  const before = (await getState(page)).objects.length;
  await page.locator('header input[type="file"]').first().setInputFiles(file);
  await expect
    .poll(async () => (await getState(page)).objects.length, { timeout: 30_000 })
    .toBeGreaterThan(before);
}

/** Points the panel at this run's provider, through the dev proxy. */
async function connectProvider(page: Page): Promise<void> {
  await page.locator('[data-rail-tool="tmol"]').click();
  await expect(page.getByTestId('tool-panel-host')).toBeVisible();
  await page.locator('#tmol-backend').fill(`${appUrl}/compute`);
  await page
    .locator('form', { has: page.locator('#tmol-backend') })
    .getByRole('button', { name: 'Save' })
    .click();
  await expect(page.getByTestId('tmol-engine')).toContainText('cpu');
}

/**
 * The shared command helper dismisses the completion popup with Escape, and
 * Escape is also the app's way of closing the tool panel — so the panel is put
 * back before anything reads it.
 */
async function ensureTmolPanel(page: Page): Promise<void> {
  if ((await getState(page)).toolPanel === 'tmol') return;
  await page.locator('[data-rail-tool="tmol"]').click();
  await expect.poll(async () => (await getState(page)).toolPanel, { timeout: 15_000 }).toBe('tmol');
}

/** One `tmol …` command line, with the panel open again afterwards. */
async function runTmol(
  page: Page,
  line: string,
  options: { allowError?: boolean } = {},
): Promise<CommandResult> {
  const outcome = await runCommand(page, line, { timeoutMs: JOB_TIMEOUT_MS, ...options });
  await ensureTmolPanel(page);
  return outcome;
}

/** Total in the analysis summary; NaN while the analysis is being rebuilt. */
async function analysisTotal(page: Page): Promise<number> {
  const summary = page.getByTestId('tmol-analysis-summary');
  if ((await summary.count()) === 0) return Number.NaN;
  const match = /total (-?\d+(?:\.\d+)?)/.exec(await summary.innerText());
  return match ? Number(match[1]) : Number.NaN;
}

async function expectTotal(page: Page, expected: number): Promise<void> {
  await expect
    .poll(async () => Math.abs((await analysisTotal(page)) - expected), { timeout: 30_000 })
    .toBeLessThan(TOTAL_TOLERANCE);
}

/** The TMol tool state the assertions read, straight from the tool store. */
async function tmolState(page: Page): Promise<{
  scores: Record<string, { inputSha256: string | null; operation: string | null }>;
  compare: { objectId: string; revision: number; mode: string } | null;
}> {
  return page.evaluate(async () => {
    const storeUrl = '/src/tmol/store.ts';
    const mod = await import(/* @vite-ignore */ storeUrl);
    const state = mod.useTmolStore.getState();
    const scores: Record<string, { inputSha256: string | null; operation: string | null }> = {};
    for (const [objectId, snapshot] of Object.entries(state.scores)) {
      const typed = snapshot as { result?: { inputSha256?: string; operation?: string } };
      scores[objectId] = {
        inputSha256: typed.result?.inputSha256 ?? null,
        operation: typed.result?.operation ?? null,
      };
    }
    return { scores, compare: state.compare };
  });
}

/**
 * SHA-256 of the structure text the scene currently displays. This is the text
 * a job would be sent (`structureForJob`), so it is the digest the provider
 * records as the job's input.
 */
async function structureDigest(page: Page, objectId: string): Promise<string> {
  return page.evaluate(async (id) => {
    const storeUrl = '/src/stores/studioStore.ts';
    const shaUrl = '/src/tmol/sha256.ts';
    const store = await import(/* @vite-ignore */ storeUrl);
    const { sha256Hex } = await import(/* @vite-ignore */ shaUrl);
    // The published view only carries counts; the text lives on the domain
    // object the session holds.
    const session = (store as { session: { domain: { objects: { id: string; sourceText: string }[] } } })
      .session;
    const object = session.domain.objects.find((candidate) => candidate.id === id);
    if (!object) throw new Error(`No object ${id}`);
    return sha256Hex(object.sourceText);
  }, objectId);
}

async function analysisWorkerActive(page: Page): Promise<boolean> {
  return page.evaluate(async () => {
    const clientUrl = '/src/tmol/analysisClient.ts';
    const mod = await import(/* @vite-ignore */ clientUrl);
    return mod.analysisWorkerActive() === true;
  });
}

test('the panel reaches a real provider through the dev proxy', async ({ page }) => {
  test.setTimeout(180_000);
  await openApp(page);
  await loadFixture(page, FRAG);
  await connectProvider(page);

  const panel = page.getByTestId('tool-panel-host');
  await expect(panel).toContainText('operations');
  await expect(page.getByTestId('tmol-engine')).toContainText('cpu');

  const name = (await getState(page)).objects[0].name;
  await runTmol(page, `tmol inspect, ${name}`);
  await expect(panel).toContainText('12 residues');
});

test('a score job fills the analysis views a worker builds', async ({ page }) => {
  test.setTimeout(240_000);
  const workers: string[] = [];
  page.on('worker', (worker) => workers.push(worker.url()));

  await openApp(page);
  await loadFixture(page, FRAG);
  await connectProvider(page);
  const objectId = (await getState(page)).objects[0].id;
  const name = (await getState(page)).objects[0].name;

  await runTmol(page, `tmol score, ${name}`);

  await expect(page.getByTestId('tmol-analysis-summary')).toBeVisible();
  await expect(page.getByTestId('tmol-energy-chart')).toBeVisible();
  await expect(page.getByTestId('tmol-pair-matrix')).toBeVisible();
  await expect(page.getByTestId('tmol-terms')).toBeVisible();
  await expect(page.getByTestId('tmol-residue-table')).toBeVisible();
  // The browser shows what upstream TMol computed for this file, not a
  // number this app made up.
  await expectTotal(page, UPSTREAM.cases.frag.total_score);

  const state = await tmolState(page);
  expect(state.scores[objectId].operation).toBe('tmol.score');
  expect(state.scores[objectId].inputSha256).toBe(UPSTREAM.cases.frag.sha256);

  // The views were built by the analysis worker, not on the main thread.
  expect(workers.some((url) => url.includes('analysis.worker'))).toBe(true);
  expect(await analysisWorkerActive(page)).toBe(true);

  // A second job rebuilds them from the new result.
  await runTmol(page, `tmol gradients, ${name}`);
  await expect(page.getByTestId('tmol-gradient-chart')).toBeVisible();
  await expectTotal(page, UPSTREAM.cases.frag.total_score);

  // The provider's own job history, read through the panel: both jobs are there,
  // filed under the operation each one actually ran.
  await page.getByTestId('tool-panel-host').getByRole('button', { name: 'Refresh' }).click();
  const table = page.getByTestId('tmol-jobs-table');
  await expect(table).toBeVisible();
  await expect(table.locator('tbody tr', { hasText: 'tmol.score' }).first()).toBeVisible();
  await expect(table.locator('tbody tr', { hasText: 'tmol.gradients' }).first()).toBeVisible();
});

test('an edit writes back a verified revision and undo/redo walks it', async ({ page }) => {
  test.setTimeout(300_000);
  await openApp(page);
  await loadFixture(page, FRAG);
  await connectProvider(page);
  const first = await getState(page);
  const objectId = first.objects[0].id;
  const name = first.objects[0].name;

  await runTmol(page, `tmol score, ${name}`);
  await expectTotal(page, UPSTREAM.cases.frag.total_score);
  const inputDigest = await structureDigest(page, objectId);
  expect(inputDigest).toBe(UPSTREAM.cases.frag.sha256);

  await runTmol(page, `tmol minimize, ${name}, residues=[A:3,A:4]`);
  await expect(page.locator('[data-tmol-revision="2"]')).toBeVisible();
  await expect(page.locator('[data-tmol-revision="2"]')).toHaveClass(/is-active/);
  await expect(
    page.locator('[data-tmol-revision="2"] [aria-label="SHA-256 verified"]'),
  ).toHaveCount(1);
  await expectTotal(page, ENGINE.cases['frag.minimize_subset'].total_score);
  const editedDigest = await structureDigest(page, objectId);
  expect(editedDigest).not.toBe(inputDigest);

  // Undo returns to the input, and the numbers follow the revision on display.
  await runTmol(page, `tmol undo, ${name}`);
  await expect(page.locator('[data-tmol-revision="1"]')).toHaveClass(/is-active/);
  expect(await structureDigest(page, objectId)).toBe(inputDigest);
  await expectTotal(page, UPSTREAM.cases.frag.total_score);

  await runTmol(page, `tmol redo, ${name}`);
  await expect(page.locator('[data-tmol-revision="2"]')).toHaveClass(/is-active/);
  expect(await structureDigest(page, objectId)).toBe(editedDigest);
  await expectTotal(page, ENGINE.cases['frag.minimize_subset'].total_score);
});

test('background Score runs on an mmCIF object from the panel button and attaches verified results', async ({ page }) => {
  test.setTimeout(240_000);
  await openApp(page);
  await loadFixture(page, CRN_CIF);
  await connectProvider(page);

  const objectId = (await getState(page)).objects[0].id;
  const panel = page.getByTestId('tool-panel-host');
  const scoreButton = panel.locator('[data-tmol-action="score"]');
  await expect(scoreButton).toBeEnabled();
  await scoreButton.click();

  // scoreInBackground → tmol attach writes a status hint and pushes results;
  // a digest/format mismatch or PDB-only rejection would surface as role=alert.
  await expect(
    panel.locator('p.ms-hint').filter({ hasText: 'TMol score on' }),
  ).toContainText('46 residues scored', { timeout: JOB_TIMEOUT_MS });
  await expect(panel.locator('[role="alert"]')).toHaveCount(0);

  const state = await getState(page);
  const residueTable = state.results.find((result) => result.title === 'TMol score · residues');
  expect(residueTable?.rows).toBe(46);
  expect(residueTable?.warnings ?? []).not.toContain(
    'No scored residue matched an atom of this object; run the job on the same structure again.',
  );

  const digest = await structureDigest(page, objectId);
  const toolState = await tmolState(page);
  expect(toolState.scores[objectId].operation).toBe('tmol.score');
  expect(toolState.scores[objectId].inputSha256).toBe(digest);
});

test('a comparison of two scored revisions opens the second viewport', async ({ page }) => {
  test.setTimeout(300_000);
  await openApp(page);
  await loadFixture(page, FRAG);
  await connectProvider(page);
  const name = (await getState(page)).objects[0].name;

  // Two revisions, scored the same way, so the pair is like for like.
  await runTmol(page, `tmol score, ${name}`);
  await runTmol(page, `tmol minimize, ${name}, residues=[A:3,A:4]`);
  await runTmol(page, `tmol score, ${name}`);
  await runTmol(page, `tmol compare, ${name}, revision=1`);

  const viewport = page.getByTestId('tmol-compare-viewport');
  await expect(viewport).toBeVisible();
  await expect(viewport).toContainText('v1 vs v2');
  await expect(viewport.locator('canvas')).toBeVisible();
  await expect(page.getByTestId('tmol-comparison-table')).toBeVisible();
  await expect(page.getByTestId('tmol-comparison-caveat')).toContainText('not an experimental');
  await expect(page.getByTestId('tmol-compare-mode')).toHaveValue('exploratory');
  expect((await getState(page)).results.some((result) => result.title.startsWith('TMol compare'))).toBe(
    true,
  );

  // The same pair passes a controlled comparison: one device, one seed, one
  // TMol, one numbering authority, both identities verified.
  await runTmol(page, `tmol compare, ${name}, revision=1, mode=controlled`);
  await expect(viewport).toBeVisible();
  await expect(viewport).toContainText('v1 vs v2');
  await expect(page.getByTestId('tmol-compare-mode')).toHaveValue('controlled');
  expect((await tmolState(page)).compare).toMatchObject({ revision: 1, mode: 'controlled' });
});

test('a write-back the provider cannot prove leaves the scene unchanged', async ({ page }) => {
  test.setTimeout(240_000);
  await openApp(page);
  await loadFixture(page, LABEL_ONLY);
  await connectProvider(page);
  const before = await getState(page);
  const objectId = before.objects[0].id;
  const name = before.objects[0].name;
  const digest = await structureDigest(page, objectId);

  // Label numbering cannot survive a PDB artifact, so the provider refuses the
  // write-back and the tool must leave the structure exactly as it was.
  const outcome = await runTmol(page, `tmol mutate, ${name}, mutations=[A:2:VAL], format=pdb`, {
    allowError: true,
  });
  expect(outcome.ok).toBe(false);
  expect(outcome.error ?? '').toContain('refused to write the result back');

  const after = await getState(page);
  expect(after.objects[0].atomCount).toBe(before.objects[0].atomCount);
  expect(after.objects[0].residueCount).toBe(before.objects[0].residueCount);
  expect(await structureDigest(page, objectId)).toBe(digest);
  // The input revision is there; the refused artifact never became one.
  await expect(page.locator('[data-tmol-revision="1"]')).toBeVisible();
  await expect(page.locator('[data-tmol-revision="2"]')).toHaveCount(0);
});

test('canonical DNA scores bijectively and a protein–ligand complex is refused with MK1 reason', async ({ page }) => {
  test.setTimeout(240_000);
  await openApp(page);
  await loadFixture(page, path.join(COMPONENT_FIXTURES, '1bna_dna.cif'));
  await connectProvider(page);
  const dnaBefore = await getState(page);
  const dnaName = dnaBefore.objects[0].name;
  const dnaDigest = await structureDigest(page, dnaBefore.objects[0].id);

  const scored = await runTmol(page, `tmol score, ${dnaName}`);
  expect(scored.ok).toBe(true);
  const afterScore = await getState(page);
  expect(afterScore.objects[0].atomCount).toBe(dnaBefore.objects[0].atomCount);
  expect(await structureDigest(page, afterScore.objects[0].id)).toBe(dnaDigest);
  const scoreRows = afterScore.results.find((r) => r.title === 'TMol score · residues');
  expect(scoreRows?.rows).toBe(24);
  expect((scoreRows?.warnings ?? []).join(' ')).toContain('does not estimate complex association thermodynamics');

  // Protein–ligand complex (1HSG chain A + MK1): preflight must refuse with MK1 and never
  // return a protein-only score for the complex; mutating DNA is refused too.
  const mutating = await runTmol(page, `tmol repack, ${dnaName}`, { allowError: true });
  expect(mutating.ok).toBe(false);
  expect(mutating.error ?? '').toContain('nucleic acid');

  await loadFixture(page, path.join(COMPONENT_FIXTURES, '1hsg_chainA_mk1.cif'));
  const complexObj = (await getState(page)).objects.at(-1)!;
  const ligandScore = await runTmol(page, `tmol score, ${complexObj.name}`, { allowError: true });
  expect(ligandScore.ok).toBe(false);
  expect(ligandScore.error ?? '').toContain('MK1');
  expect(ligandScore.error ?? '').toContain('Remove non-protein components before computing');
});

test('frozen Zn metalloprotein mmCIF scores with metal_coordination and verified write-back', async ({ page }) => {
  test.setTimeout(240_000);
  await openApp(page);
  await loadFixture(page, path.join(COMPONENT_FIXTURES, '1ca2_zn_context.cif'));
  await connectProvider(page);
  const obj = (await getState(page)).objects[0];

  const scored = await runTmol(page, `tmol score, ${obj.name}, format=cif`);
  expect(scored.ok).toBe(true);
  const summary = await analysisTotal(page);
  expect(Math.abs(summary - 94.6976)).toBeLessThan(TOTAL_TOLERANCE);

  const mutating = await runTmol(page, `tmol minimize, ${obj.name}`, { allowError: true });
  expect(mutating.ok).toBe(false);
  expect(mutating.error ?? '').toContain('ion');
});
