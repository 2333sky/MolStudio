/** Run with pi-science's tsx. Real inspector, MCP probe, SDK and TMol service. */
import { chromium } from '@playwright/test';
import { readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import assert from 'node:assert/strict';

const pi = resolve(process.argv[2]);
const server = pi + '/apps/server';
const sdk = server + '/node_modules/@modelcontextprotocol/sdk/dist/esm/client/';
const { connectAndListMcpTools } = await import(server + '/src/mcp/connector-probe.ts');
const { createMcpFetch } = await import(server + '/src/mcp/runtime-fetch.ts');
const { Client } = await import(sdk + 'index.js');
const { StreamableHTTPClientTransport } = await import(sdk + 'streamableHttp.js');
const endpoint = 'http://127.0.0.1:8789/mcp';
const token = process.env.TMOL_TOKEN_FILE ? readFileSync(process.env.TMOL_TOKEN_FILE, 'utf8').trim() : process.env.TMOL_TOKEN;
process.env.MS_TEST_AUTH = 'Bearer ' + token;
const tools = await connectAndListMcpTools({
  connector_id: 'molstudio', transport: 'streamable_http', endpoint_url: endpoint,
  runtime_config: { allow_private: true, environment: {}, headers: {
    Authorization: { kind: 'environment', name: 'MS_TEST_AUTH' },
  } },
}, pi);
assert.ok(tools.some(t => t.name === 'workspace_score'));
console.log('pi-science probe:', tools.length, 'tools');
const agent = new Client({ name: 'pi-science-test', version: '1' });
await agent.connect(new StreamableHTTPClientTransport(new URL(endpoint), {
  requestInit: { headers: { Authorization: process.env.MS_TEST_AUTH } },
  fetch: createMcpFetch({ connectorId: 'molstudio', endpoint, allowPrivate: true }),
}));
const call = async (name, args) => {
  const reply = await agent.callTool({ name, arguments: args });
  if (reply.isError) throw new Error(reply.content[0].text);
  return JSON.parse(reply.content[0].text);
};
async function until(callback, description) {
  for (let i = 0; i < 180; i++) {
    const value = await callback();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  throw new Error('Timed out: ' + description);
}
const pdb = readFileSync('services/tmol/gly.pdb', 'utf8');
const cwd = '/fixture/' + randomUUID();
const ref = { project: 'pi-' + createHash('sha256').update(cwd).digest('hex'),
              sha: createHash('sha256').update(pdb).digest('hex') };
const fixture = 'ms-' + randomUUID();
const file = pi + '/frontend/' + fixture;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH,
  args: ['--enable-unsafe-swiftshader', '--use-angle=swiftshader'] });
try {
  writeFileSync(file + '.html', '<!doctype html><div id="root" style="height:850px"></div><script type="module" src="/' + fixture + '.tsx"></script>', {flag: 'wx'});
  writeFileSync(file + '.tsx', `
    import {createRoot} from 'react-dom/client';
    import {FilePreviewInspector} from './src/components/inspector/FilePreviewInspector';
    import './src/index.css';
    import './src/i18n';
    createRoot(document.querySelector('#root')).render(
      <FilePreviewInspector cwd={${JSON.stringify(cwd)}} data={{variant:'file',filename:'gly.pdb',path:'gly.pdb',
      root:'workspace',content:${JSON.stringify(pdb)}}} onClose={()=>{}} />);
  `, {flag: 'wx'});
  async function open() {
    const page = await browser.newPage({ viewport: {width: 1420, height: 920} });
    page.on('pageerror', err => console.error(err.message));
    await page.goto('http://127.0.0.1:5173/' + fixture + '.html');
    await page.locator('[data-ms-share]').click();
    await page.locator('[data-ms-project="' + ref.project + '"]').waitFor();
    return page;
  }
  const view = (page, fn) => page.frameLocator('iframe[title=MolStudio]').locator('body').evaluate(fn);
  const first = await open();
  const initial = await call('workspace_read', {...ref, include_pdb: true});
  assert.equal(initial.pdb, pdb);
  await view(first, () => window.molstudioBridge.execute('select sele, resi 2'));
  const selected = await until(async () => {
    const state = await call('workspace_read', ref);
    return state.selection.length === 4 && state;
  }, 'viewer selection');
  assert.ok(selected.selection.every(k => k.startsWith('A:2:GLY:')));
  console.log('Viewer → MCP', selected.selection);
  await call('workspace_select', {...ref, revision: selected.revision, keys:['A:1:GLY:CA']});
  await until(() => view(first, () => window.molstudioBridge.view().selection.atomCount === 1), 'agent selection');
  // The Score records the selection at the revision the caller names, so the
  // revision is read first and sent with the request.
  const current = await call('workspace_read', ref);
  const job = await call('workspace_score', {...ref, request_id:randomUUID(), revision: current.revision});
  await first.locator('[data-ms-job="' + job.job_id + '"]').waitFor();
  await first.close();
  const result = await until(async () => {
    const state = await call('workspace_result', {...ref, ...job});
    if (state.error) throw new Error(state.error);
    return state.result && state;
  }, 'score');
  assert.deepEqual(result.selection, ['A:1:GLY:CA']);
  const second = await open();
  await until(() => view(second, () => window.molstudioBridge.view().results.length >= 3), 'restored results');
  assert.equal(await view(second, () => window.molstudioBridge.view().selection.atomCount), 1);
  console.log('MCP → new browser session', result.result.total_score);
  await second.locator('[data-ms-score]').click();
  const job2 = await until(async () => (await call('workspace_read', ref)).jobs.find(j =>
    j.origin.startsWith('view-') && j.state === 'succeeded'), 'viewer score');
  assert.equal(job2.total, result.result.total_score);
  console.log('Viewer → MCP score', job2.total);
  const added = await call('workspace_add', {project:ref.project, name:'other.pdb',pdb:pdb.replace('0.000','0.001')});
  await second.getByText('Refresh structures', {exact:true}).click();
  await second.getByLabel('Project structures').selectOption(added.sha);
  await until(() => view(second, () => window.molstudioBridge.view().objects.length === 1 &&
    window.molstudioBridge.view().selection.atomCount === 0), 'switch structure');
  console.log('Agent structure switch OK');
} finally {
  await browser.close();
  await agent.close();
  for (const ext of ['.tsx','.html']) { try { unlinkSync(file + ext); } catch {} }
}
// pi-science's shared undici dispatcher can keep an SSE socket alive after client.close().
console.log('PASS: workspace round trip');
process.exit(0);
