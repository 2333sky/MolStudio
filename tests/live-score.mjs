import { chromium } from '@playwright/test';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const job = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const pdb = readFileSync('services/tmol/gly.pdb', 'utf8');
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH,
  args: ['--enable-unsafe-swiftshader', '--use-angle=swiftshader'],
});
try {
  const page = await browser.newPage();
  page.on('pageerror', error => console.error(error));
  await page.goto('http://127.0.0.1:5173/');
  const result = await page.evaluate(async ({job, pdb}) => {
    const {createMolStudio} = await import('/src/sdk.ts');
    const mount = async tmol => {
      const container = document.createElement('div');
      container.style.cssText = 'width:1000px;height:700px';
      document.body.append(container);
      return createMolStudio({container, tmol});
    };
    const a = await mount({provider: '/compute'});
    const b = await mount(false);
    const check = outcome => {
      if (outcome.status !== 'ok') throw new Error(JSON.stringify(outcome));
      return outcome.message;
    };
    check(await a.loadPdb(pdb));
    const attached = check(await a.attachScore(job.job_id));
    const color = check(await a.execute('tmol color'));
    let submitted;
    const direct = check(await a.score(a.view().objects[0].id, id => { submitted = id; }));
    if (!submitted || submitted === job.job_id) throw new Error('Missing independent job');
    const results = a.view().results.length;
    const empty = b.view().objects.length;
    const disabled = await b.execute('tmol score');
    b.dispose();
    a.dispose();
    const c = await mount({provider: '/compute'});
    check(await c.loadPdb(pdb.replace('0.000', '0.001')));
    const mismatch = await c.attachScore(job.job_id);
    c.dispose();
    return {attached, color, direct, results, empty, disabled, mismatch,
            frames: document.querySelectorAll('iframe[title=MolStudio]').length};
  }, {job, pdb});
  console.log(result);
  assert.equal(result.empty, 0);
  assert.equal(result.frames, 0);
  assert.match(result.disabled.message, /disabled/i);
  assert.match(result.mismatch.message, /mismatch/i);
  assert.match(result.color, /13 atoms in 3 residues/);
  assert.ok(result.results >= 3);
  assert.equal(result.direct, result.attached);
  assert.ok(Math.abs(Number(result.direct.match(/total ([-.\d]+)/)[1]) - job.total) < .01);
} finally {
  await browser.close();
}
