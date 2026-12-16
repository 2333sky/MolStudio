# MolStudio Light UI Redesign Plan (v1)

Date: 2026-12-17. Source: user request m00668 — make the UI white with no dark theme, deeply improve it with [heydamir/unslop](https://github.com/heydamir/unslop) and [emilkowalski/skills](https://github.com/emilkowalski/skills), plan first, then execute and open a PR.

Reference snapshots were read on 2026-12-17 from the `main` branches of both repositories (plain downloaded snapshots, not pinned git commits). Rules adapted from unslop are credited to Damir Sokolovsky (`@heydamir`, CC BY 4.0); design-engineering rules are credited to Emil Kowalski (`emilkowalski/skills`).

## 1. Direction (unslop, five lines)

- **Product**: a browser structure-biology workbench — load PDB/mmCIF, use PyMOL commands and the mouse for selection, display, measurement, pocket and interaction analysis, then read result tables.
- **Character**: like a carefully ruled lab notebook — white paper, graphite grey, calm, exact.
- **World**: a daylight lab bench — white paper, frosted glass slides, graphite rulers. The only saturated colours come from the molecule itself and quantitative data.
- **Moments**: the 3D molecule/surface on white, overlaid with ink-like annotation, and one clean measured/contact table.
- **Signature**: a 2px ruler tick marks the active tool, active drawer tab and active row; measurement endpoints share the same tick language.

## 2. Audit summary (m00717 reports, baseline at `21e619f`)

- One theme source only: `src/styles/tokens.css` (`color-scheme: dark`); no light branch exists.
- 261 hard-coded colour literals across CSS/TSX/TS; Viewport chrome uses dark glass `rgba(13,18,25,…)`, black shadows and coloured glows; modals use `rgba(0,0,0,.14)` footers.
- Current accent/semantic colours fail contrast on white: accent `#3ec5f0` ≈2.0:1, success `#34d399` ≈1.9:1, danger `#f87171` ≈2.8:1, warning `#fbbf24` ≈1.7:1, selection `#60a5fa` ≈2.5:1, measure `#a78bfa` ≈2.7:1, pocket `#22d3ee` ≈1.8:1, interactions `#f472b6` ≈2.65:1.
- Dark defaults / options exist in `src/domain/state.ts:214`, `src/persistence/project.ts:319`, `src/components/panels/LightingPanel.tsx`, `src/components/capture/CaptureDialog.tsx`, `src/components/viewport/Viewport.tsx:61`, `src/stores/session.ts:1717-1815`, `src/commands/handlers/display.ts:382-398`, `src/engine/molstarAdapter.ts:877-886`.
- Typography and layout issues: hard-coded 8/9/9.5px text (~32 places), 9/10px labels (17+), uppercase tracked micro-headings, off-grid 3/5/7/9/10/14/18/22px radii and paddings, 18 component CSS files without a hover media guard, no button press feedback, weak input focus, keyboard-triggered animations (HUD, tooltip, command completion/palette), missing reduced-motion coverage in some files, 390px touch targets 22–34px and 12px inputs (iOS zoom), no theme-color/safe-area/overscroll settings.
- 3D overlays on white: label fill `#111827` + 3px white halo is readable; overlay lines/markers use `#fbbf24` (measure), `#22d3ee` (pocket), `#f472b6` (interactions) — all below 3:1 on white. Marker/halo stroke is white. Axis colours `#f87171/#34d399/#60a5fa` are below 3:1 on white.
- Tests lock the dark theme: `tests/e2e/interactions-and-delivery.spec.ts:46-47,337,347` (`expectDarkPixel`), `src/tests/unit/session.test.ts:225,241`, `src/tests/unit/adapter-picking-capture.test.ts:230-242`; docs/verification references.
- Observer captured 14 pre-change baseline scenes at `/home/agentuser/.dsh/bot/workspace/obs-molstudio/light-baseline/` (1440×900 and 390×844, DPR 1, 0 errors). Baseline chrome is `rgb(8,11,16)`/`rgb(13,18,25)` and the default viewport is `rgb(31,41,55)`.

## 3. Decisions

1. **One light theme only.** No dark surfaces, no dark options, no dark default. `color-scheme: light`.
2. **Legacy compatibility.** Old project files with `lighting.background: 'dark'`, missing lighting, or legacy scripts `bg_color dark` / `style background, dark` map silently to `white`. Schema stays version 1 and reads old files. `bg_color white` on an already white scene is a no-op.
3. **Custom scientific background hex remains allowed** (`bg_color #rrggbb`, Lighting custom hex field) for figure output; it is not a theme. UI presets/options only offer white and current scene; no Dark preset anywhere.
4. **PyMOL palette and structure/representation colours are data, not theme** (e.g. `color yellow, ligand` stays yellow; `colorThemes.ts`, `constants.ts`, `recipes.ts` data palettes unchanged).
5. **Overlay + UI semantic colours are darkened for white** and kept in sync between `tokens.css` and `src/commands/handlers/analysis.ts`: measure `#6d28d9`, pocket `#0f766e`, interactions `#be185d`, selection `#1d4ed8`, ligand `#a16207`, superpose `#c2410c`. Keep the white halo/stroke around dark labels/markers where it helps separate them from molecular graphics.
6. **Contracts preserved**: all `data-testid`, class names, element ids, keyboard shortcuts, commands, undo/redo, selection, measure, recipe, save/load, capture and API semantics stay; UI reads `useStudio()` / calls `studioApi.*` only. No new dependencies; no Mol* engine logic change.

## 4. Light token specification

Surfaces:
- `--ms-bg-app: #f5f7fa`; `--ms-bg-1: #ffffff`; `--ms-bg-2: #ffffff`; `--ms-bg-3: #f1f4f8`; `--ms-bg-4: #e9edf2`; `--ms-bg-viewport: #ffffff`; `--ms-bg-input: #f8fafc`; new `--ms-surface-float: rgba(255,255,255,.95)` for all viewport chrome/menus.
- hover `rgba(15,23,42,.045)`; pressed `rgba(15,23,42,.085)`; accent-soft `rgba(3,105,161,.10)`; accent-softer `rgba(3,105,161,.055)`; danger-soft `rgba(185,28,28,.08)`; warning-soft `rgba(180,83,9,.09)`; success-soft `rgba(21,128,61,.09)`; backdrop `rgba(226,232,240,.78)`.
- borders `rgba(15,23,42,.08/.14/.24)`; shadows neutral only: pop `0 8px 24px rgba(15,23,42,.10), 0 0 0 1px var(--ms-border-2)`; modal `0 24px 64px rgba(15,23,42,.14), 0 0 0 1px var(--ms-border-2)`; panel `0 -8px 24px rgba(15,23,42,.07)`.

Text:
- `--ms-text-1 #0f172a` (≈17.9:1 on white), `--ms-text-2 #334155` (≈10.4:1), `--ms-text-3 #526174` (≈6.3:1), `--ms-text-4 #5d6b7d` (≈5.4:1; ≥4.6 on `#e9edf2`), inverse `#ffffff`.

Accent / semantic:
- accent `#0369a1` (≈5.9:1 with white text), accent-strong `#075985` (≈7.6:1), accent-ink `#ffffff`; success `#166534`; warning `#b45309`; danger `#b91c1c`; danger-strong `#991b1b`.
- role colours (white-background contrast): ligand `#a16207`, pocket `#0f766e`, interactions `#be185d`, measure `#6d28d9`, selection `#1d4ed8`, superpose `#c2410c`.

## 5. Type, spacing, icons, copy

- Font sizes: 2xs 11px, xs 12px, sm 13px, md 14px, lg 16px, xl 18px, 2xl 22px; minimum text 11px; meta 11–12/16; body 13–14/20; title 14–16/600; weights 400/500 (600 rare); no uppercase tracked micro-headings, no negative tracking under 16px, no italic emphasis. Numbers use `tabular-nums` (`.ms-mono`).
- 4px spacing steps only (0/4/8/12/16/20/24/32; invisible hairline and tiny icon nudges excepted). Radii: xs 4, sm 6, md 8, lg 12; pills only for status dots/toggle knobs; nested radius = outer − padding.
- Icons: lucide, one size 16 (14 only in ≤24px compact rows), stroke 1.5, inherit text role colour, emoji never used as UI icons.
- Copy: sentence case, no exclamations or hype, no trailing periods on labels, concise placeholders; PyMOL syntax, command names, error messages and contract copy unchanged. Keep `No structure loaded — chain map appears after fetch or load.`, `Show cartoon`, etc.

## 6. Motion & interaction (emil + unslop)

- One easing curve `--ms-ease: cubic-bezier(0.23, 1, 0.32, 1)` (ease-out); durations 120ms fast / 160ms standard / 220ms slow / 240ms modal; hover/colour transitions use named properties only (no `transition: all`, no shadow/width/height/top/left transitions).
- Press feedback `transform: scale(.97)` 160ms on buttons/pressables.
- Menu/popover: 120–140ms fade + ≤2px rise + `scale(.98)` from trigger origin; modal: 200ms opacity + `scale(.98)` centered; toast 180ms; no `scale(0)`.
- **No animation** for keyboard/high-frequency UI: ⌘K command palette, command completion, ghost echo, HUD, tooltips, input focus rings, toggles, selection changes.
- Hover effects wrapped in `@media (hover: hover) and (pointer: fine)`; coarse pointers use `:active`/`:focus-visible`.
- `prefers-reduced-motion: reduce`: remove movement/scales/animations, keep opacity/colour transitions and loading spinners.
- Focus-visible ring high contrast; selection/measure/interaction states pair colour with text or shape.
- Touch/390: interactive targets ≥40px where space allows (icon sizes unchanged; padding/pseudo-element expansion), form controls 16px on narrow screens, `theme-color #ffffff`, `viewport-fit=cover`, safe-area padding, `overscroll-behavior`, `touch-action: manipulation`, tap highlight removed, body/data remains selectable; app shell uses `100dvh`.

## 7. Work split

- Designer `MOL-15`, branch `feat/light-ui`, worktree `/home/agentuser/.dsh/bot/workspace/MolStudio-light-ui`: all UI CSS under `src/styles/**` and `src/components/**`, UI TSX/copy/options in components + `Viewport.tsx` background branch + `LightingPanel`/`CaptureDialog` dark options removed, `index.html` meta; keep contracts and testids.
- Fixer `MOL-16`, branch `feat/light-core`, worktree `/home/agentuser/.dsh/bot/workspace/MolStudio-light-core`: `src/domain/**`, `src/stores/**`, `src/engine/**`, `src/commands/**`, `src/persistence/**`, `src/tools/**`, `src/app/format.ts`, `src/tests/**`, `tests/e2e/**`: default/legacy mapping, dark removal from session menu/commands, overlay colours, unit/E2E updates and new light-theme assertions.
- Chief: merge both into `feat/light-ui-pr` (`MolStudio-light-integration`), conflict resolution, PR branch push via GitHub API, evidence images on orphan branch, PR body with before/after evidence.
- Reviewer `MOL-18`: independent review + Librarian's 25-point checklist; formal PASS/CHANGES_REQUESTED.
- Observer `MOL-19`: re-capture same 14 scenes with same script/viewports on merged branch; before/after comparison, contrast measurements, overflow/console checks.
- Fixer `MOL-17`: after merge run full verification (typecheck, unit, build, E2E, new light tests), update `docs/verification.md` / README notes with real results and known boundaries.

## 8. Verification gate

`npm run typecheck`, `npm test`, `npm run build`, `npm run test:e2e` all pass on merged branch; new tests cover default white, legacy dark → white migration, `bg_color dark` mapping, no dark option in Lighting/Capture/context menu, light color-scheme; Observer before/after evidence; Reviewer PASS; PR opened with evidence links verified 200. P2/P3 features remain out of scope.
