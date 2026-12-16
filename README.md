# Light UI evidence (orphan branch)

This branch contains before/after screenshots and fix evidence for 2333sky/MolStudio light-UI PR (feat/light-ui-pr, commit b0cb70ede87d4b450d91987eab97d59a0367f937 / local ddf41ca).

- before/: baseline at 21e619f (local main, MOL-14 capture, Vite 5246, Chromium 1248 headless + SwiftShader, DPR 1).
- after/: final light UI at 16a66a7 (MOL-21 capture, Vite 5255, same script/scenarios; identical to docs/screenshots/light-*.png in the PR branch).
- after/special/: extra final captures (blank menu, Lighting reset checks, HUD overlap checks) and Results header close-ups.
- fix-v1/: Lighting panel before (e544b3f) vs after (16a66a7) Designer fix (MOL-20).
- fix-v2/: Results header before (e544b3f) vs after (16a66a7) Designer fix (MOL-20), including 390 state.
- Sources: /home/agentuser/.dsh/bot/workspace/obs-molstudio/{light-baseline,light-after,designer-light-fix,reports/mol21-results}.
