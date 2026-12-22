# MolStudio Score v1

See [architecture and roadmap](../../docs/architecture-tmol.md). This is a single-user, ephemeral provider for PR #11. No MolBridge installation, import or service is needed. Pair accounting and gly.pdb derive from [MolBridge](https://github.com/2333sky/MolBridge) under [MIT](LICENSE.MolBridge).

## Start on Linux

Run from the repository root with Python 3.12 and uv. Use a fresh environment.

```sh
uv venv --python 3.12
. .venv/bin/activate
uv pip install --torch-backend cpu 'torch==2.15.0+cpu' -r services/tmol/requirements.txt
OMP_NUM_THREADS=2 python -m uvicorn server:app --app-dir services/tmol --host 127.0.0.1 --port 8788
```

Use one ASGI process. For a GPU host install a compatible CUDA PyTorch and matching TMol CUDA extra instead of CPU packages in a separate environment. Set TMOL_DEVICE=cuda:0 before launching. Capabilities reports the configured device. Verify actual placement from the completed smoke result. CUDA has not been validated here.

This service has no authentication. Keep it on loopback. For a private remote host use `ssh -N -L 8788:127.0.0.1:8788 user@host` from the workstation. Do not expose either the provider or the development proxy to other users. Only submit structures authorized for that host. In a shared deployment the host must first provide authentication, authorization, quotas and project isolation.

## Browser

From the repository root in another terminal run `npm ci` then `TMOL_DEV_PROXY=1 npm run dev`. Open http://127.0.0.1:5173 and load services/tmol/gly.pdb. Run these commands one at a time or use the left rail.

```text
tmol backend http://127.0.0.1:5173/compute
tmol score
tmol color
```

For production serve the app on the same origin as the embedding page and route /compute/v1/* to the provider's /v1/* through the host. Do not open arbitrary cross-origin access. The SDK is TypeScript source for a bundler, not a published package. Use a sized container and a separate host page. The URL must point to MolStudio, never the host page itself.

```ts
import { createMolStudio } from './src/sdk'

const studio = await createMolStudio({
  container: document.querySelector<HTMLElement>('#viewer')!,
  url: '/index.html',
  tmol: { provider: '/compute' }
})
await studio.loadPdb(pdbText)
const unsubscribe = studio.subscribe(() => console.log(studio.view().selection))
const outcome = await studio.score(studio.view().objects[0].id, id => console.log(id))
if (outcome.status === 'ok') await studio.execute('tmol color')
// On host teardown
unsubscribe()
studio.dispose()
```

Use tmol: false for a viewer without the TMol tool. The panel and SDK score method run the long wait outside the editor transaction. CLI and radial commands retain PR #11 synchronous command semantics. One interactive job per frame. Host and iframe are mutually trusted. Dispose removes the frame, not server jobs.

## Agent

Configure an MCP stdio server in the harness with command set to the absolute path of the environment's Python, args containing the absolute path to services/tmol/agent.py and optional TMOL_URL (default http://127.0.0.1:8788). Pass HTTP_PROXY / HTTPS_PROXY if required by the host. Set NO_PROXY for loopback. No shell or arbitrary file access tools are exposed.

1. Call tmol_capabilities. Send tmol_score the original PDB string, optional seed and a unique request_id for retries.
2. Poll tmol_job_get with job_id and wait_s between 0 and 10. Use tmol_job_cancel to stop. Success includes total_score, terms, residues, top absolute pairs, device, versions, seed and input_sha256.
3. Load the identical PDB text in the browser. Pass the completed job_id to studio.attachScore(jobId) or run `tmol attach JOB_ID, object_name`. Use `tmol color` on that object. A changed input is rejected. The host must forward the ID. There is no shared project event broker yet.

## Live regression

With server and Vite running, activate the Python environment and execute from the repository root.

```sh
python services/tmol/smoke.py > score-job.json
npx playwright install chromium
node tests/live-score.mjs score-job.json
```

Alternatively set CHROMIUM_PATH to a compatible browser. The Python script starts a real MCP client and subprocess, verifies conflict handling, invalid input, and the sum of the decomposition. The browser checks two instances, disabled mode, a fresh job, importing the MCP job, colouring, mismatch rejection and disposal. On Linux CPU with TMol 1.1.0, torch 2.15.0+cpu and seed 1 the fixture scored approximately 7.46028. This synthetic three-residue regression is not scientific validation across protein classes.

## Limits

Only tmol.score is advertised. Input must be an untransformed single-model ASCII protein PDB, at most 1 MB, 10,000 atoms and 1,024 residues. Resolve alternate locations, missing backbone atoms and non-standard components first. Preflight checks syntax and identity, not chemical plausibility. TMol may construct missing atoms and optimizes hydrogen placement. Scores are beta2016 model outputs, not experimental free energies.

One isolated subprocess per job, one running, eight total in flight, 600-second execution timeout. At most 128 in-memory job records including active jobs. Restart loses results and idempotency keys. Persist the result in the host if needed. No native mmCIF, edit operations, persistent projects, GPU scheduling, or specific harness UI adapter in this release.
