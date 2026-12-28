#!/usr/bin/env node
/**
 * PR-E0 real-browser pixel non-inertness spike for Mol* 5.14.0 Canvas3D & postprocessing
 * (issue #22, deliverable 1).
 *
 * Reproducible under exclusive heavy lock on E2E_PORT=5404:
 *   node /tmp/ms-tools/heavy-lock.mjs exec --mode exclusive -- \
 *     env E2E_CHROMIUM_PATH="$E2E_CHROMIUM_PATH" E2E_TMOL=0 E2E_PORT=5404 \
 *     node scripts/spike-graphics-effects.mjs
 *
 * - Starts Vite dev server programmatically on E2E_PORT (default 5404, strictPort).
 * - Mounts a Mol* PluginUIContext at 800x600 with a MinimalViewport, loads
 *   tests/e2e/fixtures/1hsg.pdb and adds a cartoon representation.
 * - Applies each effect knob from a deterministic baseline via immer draft
 *   `setProps(draft => ...)` (plus plain-partial `setProps({...})` probes to verify
 *   merge semantics empirically).
 * - Captures WebGL pixels via `canvas.toDataURL('image/png')` (Mol* sets
 *   `preserveDrawingBuffer: true`), decodes via browser Image + 2D canvas and
 *   records pixel-diff fractions / mean & RMS deltas / luma / clip fractions.
 * - Writes `docs/graphics/effect-pixel-spike.json` (no PNGs written or committed)
 *   and always closes browser, Vite server and temporary entry files in `finally`.
 */
import { existsSync, readFileSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execSync } from 'node:child_process';
import { chromium } from '@playwright/test';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.E2E_PORT || 5404);
const HOST = '127.0.0.1';
const OUT_JSON = resolve(ROOT, 'docs/graphics/effect-pixel-spike.json');
const PID = process.pid;
const ENTRY_TS = resolve(ROOT, `graphics-e0-spike-entry-${PID}.ts`);
const ENTRY_HTML = resolve(ROOT, `graphics-e0-spike-${PID}.html`);

if (!process.env.E2E_CHROMIUM_PATH || !existsSync(process.env.E2E_CHROMIUM_PATH)) {
  throw new Error(`E2E_CHROMIUM_PATH is missing or does not exist: ${process.env.E2E_CHROMIUM_PATH}`);
}

const molstarVersion = JSON.parse(
  readFileSync(resolve(ROOT, 'node_modules/molstar/package.json'), 'utf8'),
).version;
const commit = (() => {
  try { return execSync('git rev-parse HEAD', { cwd: ROOT }).toString().trim(); } catch { return 'unknown'; }
})();

const W = 800, H = 600;

// Written to a temporary .ts file in worktree root for Vite to compile (deleted in finally).
const entrySource = `
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { createPluginUI } from 'molstar/lib/mol-plugin-ui/index.js';
import { DefaultPluginUISpec } from 'molstar/lib/mol-plugin-ui/spec.js';
import { Viewport } from 'molstar/lib/mol-plugin-ui/viewport.js';
import { PluginBehaviors } from 'molstar/lib/mol-plugin/behavior.js';
import { Binding } from 'molstar/lib/mol-util/binding.js';
import { createStructureRepresentationParams } from 'molstar/lib/mol-plugin-state/helpers/structure-representation-params.js';
import { StateTransforms } from 'molstar/lib/mol-plugin-state/transforms.js';
import { IlluminationPass } from 'molstar/lib/mol-canvas3d/passes/illumination.js';
import { Color } from 'molstar/lib/mol-util/color/index.js';
import 'molstar/build/viewer/molstar.css';

const W = ${W}, H = ${H};
let plugin: any;

function nextRaf(): Promise<void> {
  return new Promise((r) => requestAnimationFrame(() => r()));
}
async function sleep(ms: number) { await new Promise((r) => setTimeout(r, ms)); }

async function renderFrames(count: number, frameDelayMs = 0): Promise<void> {
  for (let i = 0; i < count; i++) {
    plugin.canvas3d.requestDraw();
    await nextRaf();
    await nextRaf();
    if (frameDelayMs > 0) await sleep(frameDelayMs);
  }
  await sleep(50);
  await nextRaf();
}

const BASELINE_DRAFT_CODE = \`
  draft.postprocessing.enabled = true;
  draft.postprocessing.occlusion = { name: 'off', params: {} };
  draft.postprocessing.shadow = { name: 'off', params: {} };
  draft.postprocessing.outline = { name: 'off', params: {} };
  draft.postprocessing.dof = { name: 'off', params: {} };
  draft.postprocessing.antialiasing = { name: 'off', params: {} };
  draft.postprocessing.sharpening = { name: 'off', params: {} };
  draft.postprocessing.bloom = { name: 'off', params: {} };
  draft.postprocessing.background.variant = {
    name: 'horizontalGradient',
    params: { topColor: 0x808080, bottomColor: 0x808080, ratio: 0.5, coverage: 'viewport' },
  };
  draft.multiSample.mode = 'off';
  draft.renderer.exposure = 1;
  draft.renderer.ambientIntensity = 0.4;
  draft.renderer.ambientColor = 0xffffff;
  draft.renderer.backgroundColor = 0x808080;
  draft.renderer.light = [{ inclination: 150, azimuth: 320, color: 0xffffff, intensity: 0.6 }];
  draft.cameraFog = { name: 'off', params: {} };
  draft.illumination.enabled = false;
\`;

async function boot() {
  document.body.style.margin = '0';
  document.body.style.background = '#ffffff';
  const mount = document.createElement('div');
  mount.id = 'spike-mount';
  mount.style.cssText = 'position:fixed;left:0;top:0;width:' + W + 'px;height:' + H + 'px;overflow:hidden';
  document.body.appendChild(mount);

  const MinimalViewport = () => createElement(Viewport);
  const baseSpec: any = DefaultPluginUISpec();
  const spec = {
    ...baseSpec,
    layout: {
      ...baseSpec.layout,
      initial: { ...baseSpec.layout?.initial, isExpanded: false, showControls: false },
    },
    components: {
      ...baseSpec.components,
      hideTaskOverlay: true,
      disableDragOverlay: true,
      controls: { top: 'none', left: 'none', right: 'none', bottom: 'none' },
      viewport: { ...baseSpec.components?.viewport, view: MinimalViewport },
    },
  };
  plugin = await createPluginUI({
    target: mount,
    render: (component, container) => createRoot(container as HTMLElement).render(component),
    spec,
  });
  await plugin.state.updateBehavior(PluginBehaviors.Representation.SelectLoci, {
    bindings: {
      clickSelect: Binding.Empty, clickSelectOnly: Binding.Empty, clickToggle: Binding.Empty,
      clickToggleExtend: Binding.Empty, clickDeselect: Binding.Empty, clickDeselectAllOnEmpty: Binding.Empty,
    },
    mark: true,
  } as any);

  const resp = await fetch('/tests/e2e/fixtures/1hsg.pdb');
  const pdbText = await resp.text();
  const rawData = await plugin.builders.data.rawData({ data: pdbText, label: '1hsg' });
  const traj = await plugin.builders.structure.parseTrajectory(rawData, 'pdb');
  const model = await plugin.builders.structure.createModel(traj);
  const sel = await plugin.builders.structure.createStructure(model);
  const structure = sel.obj?.data;
  const repParams = createStructureRepresentationParams(plugin, structure, { type: 'cartoon' } as any);
  await plugin.state.data.build()
    .to(sel)
    .apply(StateTransforms.Representation.StructureRepresentation3D as any, repParams as any)
    .commit();
  await new Promise<void>((r) => setTimeout(r, 300));
  plugin.canvas3d.setProps({ trackball: { autoAdjustMinMaxDistance: { name: 'off' } } } as any);
  plugin.canvas3d.requestCameraReset({ durationMs: 0 });
  await renderFrames(4, 50);

  const canvas = plugin.canvas3dContext.canvas as HTMLCanvasElement;
  (window as any).__canvas = canvas;
  (window as any).__capturedImages = {};
  (window as any).__plugin = plugin;

  const gl = plugin.canvas3d.webgl.gl as WebGLRenderingContext;
  const dbgExt = gl.getExtension('WEBGL_debug_renderer_info');
  const ext = plugin.canvas3d.webgl.extensions;
  const meta = {
    webglVersion: plugin.canvas3d.webgl.version,
    isWebGL2: plugin.canvas3d.webgl.isWebGL2,
    glVersionString: gl.getParameter(gl.VERSION),
    shadingLanguageVersion: gl.getParameter(gl.SHADING_LANGUAGE_VERSION),
    vendor: dbgExt ? gl.getParameter(dbgExt.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR),
    renderer: dbgExt ? gl.getParameter(dbgExt.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER),
    extensions: {
      textureFloat: !!ext.textureFloat,
      colorBufferFloat: !!ext.colorBufferFloat,
      depthTexture: !!ext.depthTexture,
      drawBuffers: !!ext.drawBuffers,
    },
    illuminationSupported: IlluminationPass.isSupported(plugin.canvas3d.webgl),
    illuminationEnabledAtDefaults: IlluminationPass.isEnabled(plugin.canvas3d.webgl, plugin.canvas3d.props.illumination),
    preserveDrawingBuffer: gl.getContextAttributes()?.preserveDrawingBuffer,
    canvasCssSize: [canvas.clientWidth, canvas.clientHeight],
    canvasBufferSize: [canvas.width, canvas.height],
    propsRendererHasInteriorDarkeningKeyInitially: 'interiorDarkening' in plugin.canvas3d.props.renderer,
    rendererParamsKeys: Object.keys(plugin.canvas3d.props.renderer),
    postprocessingKeys: Object.keys(plugin.canvas3d.props.postprocessing),
    canvasPropsTopLevelKeys: Object.keys(plugin.canvas3d.props),
  };

  (window as any).__spike = {
    meta: () => meta,
    setBaselineAndRender: async () => {
      plugin.canvas3d.setProps((draft: any) => { new Function('draft', BASELINE_DRAFT_CODE)(draft); });
      await renderFrames(4, 20);
    },
    applyInstructionsAndRender: async (instructions: any[]) => {
      plugin.canvas3d.setProps((draft: any) => { new Function('draft', BASELINE_DRAFT_CODE)(draft); });
      for (const ins of instructions) {
        if (ins.op === 'draft') {
          plugin.canvas3d.setProps((draft: any) => {
            new Function('draft', 'Color', ins.code)(draft, Color);
          });
        } else if (ins.op === 'partial') {
          plugin.canvas3d.setProps(ins.props);
        }
      }
      await renderFrames(4, 20);
      const props = plugin.canvas3d.props;
      return {
        occlusionName: props.postprocessing.occlusion.name,
        occlusionParamsKeys: Object.keys(props.postprocessing.occlusion.params || {}),
        occlusionParams: JSON.parse(JSON.stringify(props.postprocessing.occlusion.params || {}, (k, v) => typeof v === 'bigint' ? Number(v) : v)),
        outlineName: props.postprocessing.outline.name,
        shadowName: props.postprocessing.shadow.name,
        antialiasingName: props.postprocessing.antialiasing.name,
        sharpeningName: props.postprocessing.sharpening.name,
        bloomName: props.postprocessing.bloom.name,
        dofName: props.postprocessing.dof.name,
        cameraFog: JSON.parse(JSON.stringify(props.cameraFog)),
        cameraStateFog: plugin.canvas3d.camera.state.fog,
        cameraFogNear: plugin.canvas3d.camera.fogNear,
        cameraFogFar: plugin.canvas3d.camera.fogFar,
        cameraNear: plugin.canvas3d.camera.near,
        cameraFar: plugin.canvas3d.camera.far,
        backgroundVariant: props.postprocessing.background.variant.name,
        rendererKeysWithInterior: Object.keys(props.renderer).filter((k) => k.toLowerCase().includes('interior')),
        interiorDarkeningValue: (props.renderer as any).interiorDarkening,
        ambientIntensity: props.renderer.ambientIntensity,
        ambientColor: Number(props.renderer.ambientColor),
        exposure: props.renderer.exposure,
        light0: props.renderer.light[0] ? JSON.parse(JSON.stringify(props.renderer.light[0], (k, v) => typeof v === 'bigint' ? Number(v) : v)) : null,
        illuminationEnabled: props.illumination.enabled,
      };
    },
    renderExtraFrames: async (count: number, delayMs: number) => {
      await renderFrames(count, delayMs);
    },
  };
  return meta;
}

(window as any).__bootSpike = boot;
`;

const htmlSource = `<!doctype html>
<html><head><meta charset="utf-8"><link rel="icon" href="data:,"><title>PR-E0 Graphics Spike</title></head>
<body><script type="module" src="./${ENTRY_TS.split('/').pop()}"></script></body></html>
`;

const d = (code) => ({ op: 'draft', code });

const CASES = [
  {
    id: 'outline-on',
    description: 'postprocessing.outline on (scale 1, threshold 0.33, black)',
    instructions: [d(`draft.postprocessing.outline = { name: 'on', params: { scale: 1, threshold: 0.33, color: 0x000000, includeTransparent: false } };`)],
  },
  {
    id: 'outline-scale-3-threshold-0.6',
    description: 'outline scale 3, threshold 0.6 vs outline-on',
    instructions: [d(`draft.postprocessing.outline = { name: 'on', params: { scale: 3, threshold: 0.6, color: 0x000000, includeTransparent: false } };`)],
    compareAgainst: ['outline-on'],
  },
  {
    id: 'outline-color-red',
    description: 'outline color 0xff0000 vs default black outline-on',
    instructions: [d(`draft.postprocessing.outline = { name: 'on', params: { scale: 1, threshold: 0.33, color: 0xff0000, includeTransparent: false } };`)],
    compareAgainst: ['outline-on'],
  },
  {
    id: 'occlusion-on',
    description: 'postprocessing.occlusion on with Mol* defaults (samples 32, radius 5, bias 0.8)',
    instructions: [d(`draft.postprocessing.occlusion = { name: 'on', params: { samples: 32, multiScale: { name: 'off', params: {} }, radius: 5, bias: 0.8, blurKernelSize: 15, blurDepthBias: 0.5, resolutionScale: 1, color: 0x000000, transparentThreshold: 0.4 } };`)],
  },
  {
    id: 'occlusion-radius-10-bias-1.4',
    description: 'AO radius 10, bias 1.4 vs occlusion-on',
    instructions: [d(`draft.postprocessing.occlusion = { name: 'on', params: { samples: 32, multiScale: { name: 'off', params: {} }, radius: 10, bias: 1.4, blurKernelSize: 15, blurDepthBias: 0.5, resolutionScale: 1, color: 0x000000, transparentThreshold: 0.4 } };`)],
    compareAgainst: ['occlusion-on'],
  },
  {
    id: 'occlusion-radius-6-only',
    description: 'AO radius only 5 -> 6 (sensitivity to 1-unit radius step)',
    instructions: [d(`draft.postprocessing.occlusion = { name: 'on', params: { samples: 32, multiScale: { name: 'off', params: {} }, radius: 6, bias: 0.8, blurKernelSize: 15, blurDepthBias: 0.5, resolutionScale: 1, color: 0x000000, transparentThreshold: 0.4 } };`)],
    compareAgainst: ['occlusion-on'],
  },
  {
    id: 'shadow-on-default',
    description: 'postprocessing.shadow on with defaults (steps 1, maxDistance 3, tolerance 1)',
    instructions: [d(`draft.postprocessing.shadow = { name: 'on', params: { steps: 1, maxDistance: 3, tolerance: 1 } };`)],
  },
  {
    id: 'shadow-steps-32-maxDist-20',
    description: 'shadow steps 32, maxDistance 20, tolerance 0.8 vs shadow-on-default',
    instructions: [d(`draft.postprocessing.shadow = { name: 'on', params: { steps: 32, maxDistance: 20, tolerance: 0.8 } };`)],
    compareAgainst: ['shadow-on-default'],
  },
  {
    id: 'ambientIntensity-0.05',
    description: 'renderer.ambientIntensity 0.4 -> 0.05',
    instructions: [d(`draft.renderer.ambientIntensity = 0.05;`)],
  },
  {
    id: 'ambientIntensity-0.45-small-step',
    description: 'renderer.ambientIntensity 0.4 -> 0.45 (small 0.05 step)',
    instructions: [d(`draft.renderer.ambientIntensity = 0.45;`)],
  },
  {
    id: 'ambientIntensity-1.2',
    description: 'renderer.ambientIntensity 0.4 -> 1.2 (high ambient / washout probe)',
    instructions: [d(`draft.renderer.ambientIntensity = 1.2;`)],
  },
  {
    id: 'ambientColor-red',
    description: 'renderer.ambientColor 0xffffff -> 0xff0000',
    instructions: [d(`draft.renderer.ambientColor = 0xff0000;`)],
  },
  {
    id: 'interiorDarkening-draft-0',
    description: 'renderer.interiorDarkening = 0 via immer draft (key absent in 5.14.0)',
    instructions: [d(`draft.renderer.interiorDarkening = 0;`)],
  },
  {
    id: 'interiorDarkening-partial-0.8',
    description: 'renderer.interiorDarkening = 0.8 via plain partial setProps',
    instructions: [{ op: 'partial', props: { renderer: { interiorDarkening: 0.8 } } }],
  },
  {
    id: 'key-light-inclination-60',
    description: 'renderer.light[0].inclination 150 -> 60 deg (draft nested path set)',
    instructions: [d(`draft.renderer.light[0].inclination = 60;`)],
  },
  {
    id: 'key-light-azimuth-40',
    description: 'renderer.light[0].azimuth 320 -> 40 deg',
    instructions: [d(`draft.renderer.light[0].azimuth = 40;`)],
  },
  {
    id: 'key-light-intensity-0',
    description: 'renderer.light[0].intensity 0.6 -> 0 (ambient only)',
    instructions: [d(`draft.renderer.light[0].intensity = 0;`)],
  },
  {
    id: 'key-light-intensity-0.7-small-step',
    description: 'renderer.light[0].intensity 0.6 -> 0.7 (0.1 step)',
    instructions: [d(`draft.renderer.light[0].intensity = 0.7;`)],
  },
  {
    id: 'key-light-color-blue',
    description: 'renderer.light[0].color -> 0x2266ff',
    instructions: [d(`draft.renderer.light[0].color = 0x2266ff;`)],
  },
  {
    id: 'exposure-1.8',
    description: 'renderer.exposure 1 -> 1.8',
    instructions: [d(`draft.renderer.exposure = 1.8;`)],
  },
  {
    id: 'exposure-1.05-small-step',
    description: 'renderer.exposure 1 -> 1.05 (0.05 step)',
    instructions: [d(`draft.renderer.exposure = 1.05;`)],
  },
  {
    id: 'celSteps-2-non-cel-cartoon',
    description: 'renderer.celSteps 5 -> 2 on default non-celShaded cartoon (expected material-gated)',
    instructions: [d(`draft.renderer.celSteps = 2;`)],
  },
  {
    id: 'background-horizontalGradient-solid-blue',
    description: 'postprocessing.background horizontalGradient top=bottom=#1a202c (solid color recipe; variant has no "solid")',
    instructions: [d(`draft.postprocessing.background.variant = { name: 'horizontalGradient', params: { topColor: 0x1a202c, bottomColor: 0x1a202c, ratio: 0.5, coverage: 'viewport' } };`)],
  },
  {
    id: 'background-radialGradient',
    description: 'postprocessing.background radialGradient center/edge',
    instructions: [d(`draft.postprocessing.background.variant = { name: 'radialGradient', params: { centerColor: 0x334155, edgeColor: 0x020617, ratio: 0.6, coverage: 'viewport' } };`)],
  },
  {
    id: 'background-variant-off',
    description: 'postprocessing.background variant off (canvas CSS/renderer.backgroundColor fallback)',
    instructions: [d(`draft.postprocessing.background.variant = { name: 'off', params: {} };`)],
  },
  {
    id: 'antialiasing-smaa',
    description: 'postprocessing.antialiasing smaa (Mol* default AA when postprocessing enabled)',
    instructions: [d(`draft.postprocessing.antialiasing = { name: 'smaa', params: { edgeThreshold: 0.1, maxSearchSteps: 16 } };`)],
  },
  {
    id: 'antialiasing-fxaa',
    description: 'postprocessing.antialiasing fxaa defaults',
    instructions: [d(`draft.postprocessing.antialiasing = { name: 'fxaa', params: { edgeThresholdMin: 0.0312, edgeThresholdMax: 0.063, iterations: 12, subpixelQuality: 0.3 } };`)],
  },
  {
    id: 'sharpening-on',
    description: 'postprocessing.sharpening on (sharpness 0.5, denoise true) with background pass active',
    instructions: [d(`draft.postprocessing.sharpening = { name: 'on', params: { sharpness: 0.5, denoise: true } };`)],
  },
  {
    id: 'sharpening-only-background-off',
    description: 'sharpening on with background variant off and AO/shadow/outline/bloom off (PostprocessingPass.isEnabled gating probe)',
    instructions: [d(`draft.postprocessing.sharpening = { name: 'on', params: { sharpness: 0.8, denoise: true } }; draft.postprocessing.background.variant = { name: 'off', params: {} };`)],
  },
  {
    id: 'sharpening-sharpness-0.8-vs-0.5',
    description: 'sharpening sharpness 0.8 vs sharpening-on (0.5)',
    instructions: [d(`draft.postprocessing.sharpening = { name: 'on', params: { sharpness: 0.8, denoise: true } };`)],
    compareAgainst: ['sharpening-on'],
  },
  {
    id: 'bloom-on-default-emissive',
    description: 'postprocessing.bloom on Mol* default (strength 1, mode emissive) vs bloom off',
    instructions: [d(`draft.postprocessing.bloom = { name: 'on', params: { strength: 1, radius: 0, threshold: 0, mode: 'emissive', transparency: true } };`)],
  },
  {
    id: 'bloom-on-luminosity',
    description: 'bloom mode luminosity (strength 1, radius 0, threshold 0) vs bloom off baseline',
    instructions: [d(`draft.postprocessing.bloom = { name: 'on', params: { strength: 1, radius: 0, threshold: 0, mode: 'luminosity', transparency: true } };`)],
  },
  {
    id: 'bloom-luminosity-strength-1.5',
    description: 'bloom mode luminosity, strength 1.5, radius 0.5, threshold 0.2 vs bloom-on-luminosity and bloom-on-default-emissive',
    instructions: [d(`draft.postprocessing.bloom = { name: 'on', params: { strength: 1.5, radius: 0.5, threshold: 0.2, mode: 'luminosity', transparency: true } };`)],
    compareAgainst: ['bloom-on-luminosity', 'bloom-on-default-emissive'],
  },
  {
    id: 'dof-on-sphere',
    description: 'postprocessing.dof on (mode sphere, blurSize 16, blurSpread 2.5, PPM 8) with background pass active',
    instructions: [d(`draft.postprocessing.dof = { name: 'on', params: { blurSize: 16, blurSpread: 2.5, inFocus: 0, PPM: 8, center: 'camera-target', mode: 'sphere' } };`)],
  },
  {
    id: 'dof-only-background-off',
    description: 'dof on with background variant off and other passes off (pipeline gating probe)',
    instructions: [d(`draft.postprocessing.dof = { name: 'on', params: { blurSize: 16, blurSpread: 2.5, inFocus: 0, PPM: 8, center: 'camera-target', mode: 'sphere' } }; draft.postprocessing.background.variant = { name: 'off', params: {} };`)],
  },
  {
    id: 'cameraFog-on-default-intensity-15',
    description: 'cameraFog on with Mol* default intensity 15 (tests whether default cameraFog is visually perceptible)',
    instructions: [d(`draft.cameraFog = { name: 'on', params: { intensity: 15 } };`)],
  },
  {
    id: 'cameraFog-on-intensity-85',
    description: 'cameraFog on intensity 85 (fogNearFactor=(85-50)/50=0.7 -> fog starts in front of target) vs baseline',
    instructions: [d(`draft.cameraFog = { name: 'on', params: { intensity: 85 } };`)],
  },
  {
    id: 'cameraFog-intensity-65-vs-85',
    description: 'cameraFog intensity 65 vs 85 (fogNearFactor 0.3 vs 0.7)',
    instructions: [d(`draft.cameraFog = { name: 'on', params: { intensity: 65 } };`)],
    compareAgainst: ['cameraFog-on-intensity-85'],
  },
  {
    id: 'cameraFog-color-from-renderer-backgroundColor',
    description: 'cameraFog intensity 85 + renderer.backgroundColor 0x2040c0 while postprocessing bg stays grey #808080 (checks uFogColor source)',
    instructions: [d(`draft.cameraFog = { name: 'on', params: { intensity: 85 } }; draft.renderer.backgroundColor = 0x2040c0;`)],
    compareAgainst: ['cameraFog-on-intensity-85'],
  },
  {
    id: 'postprocessing-enabled-false',
    description: 'postprocessing.enabled = false (all passes already off and bg matches renderer.backgroundColor)',
    instructions: [d(`draft.postprocessing.enabled = false;`)],
  },
  {
    id: 'partial-setProps-light-partial-element',
    description: 'plain partial setProps({ renderer: { light: [{ inclination: 60 }] } }) — drops light color/intensity/azimuth?',
    instructions: [{ op: 'partial', props: { renderer: { light: [{ inclination: 60 }] } } }],
  },
  {
    id: 'partial-setProps-occlusion-incomplete-params',
    description: 'plain partial setProps({ postprocessing: { occlusion: { name: "on", params: { radius: 10 } } } }) — drops sibling params incl. multiScale (expected render crash)',
    instructions: [{ op: 'partial', props: { postprocessing: { occlusion: { name: 'on', params: { radius: 10 } } } } }],
    expectRenderCrash: true,
  },
];


async function renderRecoveryVerify(page) {
  await page.evaluate(() => window.__spike.renderExtraFrames(3, 20));
}

async function main() {
  writeFileSync(ENTRY_TS, entrySource, 'utf8');
  writeFileSync(ENTRY_HTML, htmlSource, 'utf8');

  let server;
  let browser;
  const watchdog = setTimeout(() => {
    console.error('[spike] hard timeout reached — exiting');
    process.exit(2);
  }, 240_000);
  watchdog.unref();

  try {
    server = await createServer({
      root: ROOT,
      configFile: false,
      logLevel: 'warn',
      plugins: [react()],
      resolve: { alias: { '@': resolve(ROOT, 'src') } },
      server: { host: HOST, port: PORT, strictPort: true },
    });
    await server.listen();

    browser = await chromium.launch({
      executablePath: process.env.E2E_CHROMIUM_PATH,
      headless: true,
      args: ['--no-sandbox', '--disable-dev-shm-usage'],
    });
    const context = await browser.newContext({ viewport: { width: 900, height: 700 }, deviceScaleFactor: 1 });
    const page = await context.newPage();
    const pageErrors = [];
    let activeLabel = 'boot';
    page.on('pageerror', (e) => {
      pageErrors.push({ label: activeLabel, message: String(e) });
      console.error('[pageerror]', activeLabel, String(e).slice(0, 200));
    });
    page.on('console', (msg) => {
      if (msg.type() === 'error') console.error('[console.error]', msg.text());
    });

    const url = `http://${HOST}:${PORT}/${ENTRY_HTML.split('/').pop()}`;
    await page.goto(url, { waitUntil: 'networkidle' });
    await page.waitForFunction(() => typeof window.__bootSpike === 'function', null, { timeout: 60_000 });
    const meta = await page.evaluate(() => window.__bootSpike());
    console.log('[spike] booted meta:', JSON.stringify(meta, null, 2));

    const runCapture = async (label) => {
      await page.evaluate((lbl) => {
        window.__capturedImages[lbl] = window.__canvas.toDataURL('image/png');
      }, label);
    };

    await page.evaluate(() => window.__spike.setBaselineAndRender());
    await runCapture('baseline-a');
    await page.evaluate(() => window.__spike.renderExtraFrames(5, 20));
    await runCapture('baseline-b');

    const allPairs = [
      ['noiseFloorBaselineBvsA', ['baseline-a', 'baseline-b']],
      ['selfBaselineCheck', ['baseline-a', 'baseline-a']],
    ];
    const caseRecords = [];

    for (const c of CASES) {
      activeLabel = c.id;
      const beforeErrCount = pageErrors.length;
      const readback = await page.evaluate((instr) => window.__spike.applyInstructionsAndRender(instr), c.instructions);
      if (c.extraFrames) {
        await page.evaluate((ef) => window.__spike.renderExtraFrames(ef.count, ef.delayMs), c.extraFrames);
      }
      await runCapture(c.id);
      allPairs.push([`vsBaseline:${c.id}`, ['baseline-a', c.id]]);
      for (const ref of c.compareAgainst || []) {
        allPairs.push([`vsRef:${c.id}@${ref}`, [ref, c.id]]);
      }
      caseRecords.push({
        id: c.id, description: c.description, instructions: c.instructions,
        readback, extraFrames: c.extraFrames || null, compareAgainst: c.compareAgainst || [],
        expectRenderCrash: !!c.expectRenderCrash,
        renderErrorCount: pageErrors.length - beforeErrCount,
        renderErrorSamples: [...new Set(pageErrors.slice(beforeErrCount).map((e) => e.message))],
      });
      console.log(`[spike] captured ${c.id}`);
    }

    activeLabel = 'post-cases-restore';
    await page.evaluate(() => window.__spike.setBaselineAndRender());
    await renderRecoveryVerify(page);
    const illumSupported = !!meta.illuminationSupported;
    let illuminationRecord = null;
    if (illumSupported) {
      activeLabel = 'illumination-on-24-frames';
      await page.evaluate(() => window.__spike.setBaselineAndRender());
      const illumReadback = await page.evaluate(async () => {
        const c3d = window.__plugin.canvas3d;
        c3d.setProps((draft) => {
          draft.illumination.enabled = true;
        });
        await window.__spike.renderExtraFrames(24, 40);
        return {
          illuminationEnabledInProps: c3d.props.illumination.enabled,
          isSupported: window.__spike.meta().illuminationSupported,
        };
      });
      await runCapture('illumination-on-24-frames');
      allPairs.push(['vsBaseline:illumination-on-24-frames', ['baseline-a', 'illumination-on-24-frames']]);
      illuminationRecord = {
        id: 'illumination-on-24-frames',
        description: 'illumination.enabled = true (progressive path tracing, 24 draw frames after baseline) vs baseline',
        readback: illumReadback,
      };
    }

    const statsMap = await page.evaluate(async (pairs) => {
      const images = window.__capturedImages;
      const cache = new Map();
      async function getPixels(label) {
        if (cache.has(label)) return cache.get(label);
        const img = new Image();
        img.src = images[label];
        await new Promise((res, rej) => { img.onload = () => res(); img.onerror = () => rej(new Error('img decode failed')); });
        const w = img.naturalWidth, h = img.naturalHeight;
        const c = document.createElement('canvas');
        c.width = w; c.height = h;
        const ctx = c.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(img, 0, 0);
        const entry = { data: ctx.getImageData(0, 0, w, h).data, width: w, height: h };
        cache.set(label, entry);
        return entry;
      }
      const baseImg = await getPixels('baseline-a');
      const luma = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
      const bgLuma = luma(baseImg.data[0], baseImg.data[1], baseImg.data[2]);
      const structureMask = new Uint8Array(baseImg.width * baseImg.height);
      let structureCount = 0;
      for (let i = 0; i < structureMask.length; i++) {
        const o = i * 4;
        if (Math.abs(luma(baseImg.data[o], baseImg.data[o + 1], baseImg.data[o + 2]) - bgLuma) > 25) {
          structureMask[i] = 1;
          structureCount++;
        }
      }
      async function stats(aLabel, bLabel) {
        const a = await getPixels(aLabel);
        const b = await getPixels(bLabel);
        const n = a.width * a.height;
        let gt0 = 0, gt2 = 0, gt10 = 0, sumAbs = 0, sumSq = 0, maxAbs = 0;
        let sumLumaB = 0, structLumaSumB = 0, whiteClipB = 0, blackCrushB = 0, structWhiteClipB = 0, structBlackCrushB = 0;
        for (let i = 0; i < n; i++) {
          const o = i * 4;
          const d0 = Math.abs(a.data[o] - b.data[o]);
          const d1 = Math.abs(a.data[o + 1] - b.data[o + 1]);
          const d2 = Math.abs(a.data[o + 2] - b.data[o + 2]);
          const dmax = Math.max(d0, d1, d2);
          if (dmax > 0) gt0++;
          if (dmax > 2) gt2++;
          if (dmax > 10) gt10++;
          sumAbs += (d0 + d1 + d2) / 3;
          sumSq += (d0 * d0 + d1 * d1 + d2 * d2) / 3;
          if (dmax > maxAbs) maxAbs = dmax;
          const l = luma(b.data[o], b.data[o + 1], b.data[o + 2]);
          sumLumaB += l;
          if (structureMask[i]) structLumaSumB += l;
          const whiteB = b.data[o] >= 250 && b.data[o + 1] >= 250 && b.data[o + 2] >= 250;
          const blackB = b.data[o] <= 5 && b.data[o + 1] <= 5 && b.data[o + 2] <= 5;
          if (whiteB) whiteClipB++;
          if (blackB) blackCrushB++;
          if (structureMask[i] && whiteB) structWhiteClipB++;
          if (structureMask[i] && blackB) structBlackCrushB++;
        }
        const r6 = (x) => Number(x.toFixed(6));
        const r4 = (x) => Number(x.toFixed(4));
        return {
          width: a.width, height: a.height, pixelCount: n,
          diffFractionGt0: r6(gt0 / n),
          diffFractionGt2: r6(gt2 / n),
          diffFractionGt10: r6(gt10 / n),
          meanAbsDelta: r4(sumAbs / n),
          rmsDelta: r4(Math.sqrt(sumSq / n)),
          maxAbsDelta: maxAbs,
          meanLuminanceB: r4(sumLumaB / n),
          structureMeanLuminanceB: structureCount ? r4(structLumaSumB / structureCount) : null,
          whiteClipFractionB: r6(whiteClipB / n),
          blackCrushFractionB: r6(blackCrushB / n),
          structureWhiteClipFractionB: structureCount ? r6(structWhiteClipB / structureCount) : null,
          structureBlackCrushFractionB: structureCount ? r6(structBlackCrushB / structureCount) : null,
        };
      }
      const out = {};
      for (const [name, pair] of pairs) out[name] = await stats(pair[0], pair[1]);
      out.structurePixelCount = structureCount;
      const baseLuma = baseImg.data;
      let sc = 0, sl = 0, sw = 0, sb = 0;
      for (let i = 0; i < baseImg.width * baseImg.height; i++) {
        if (!structureMask[i]) continue;
        const o = i * 4; sc++;
        sl += luma(baseLuma[o], baseLuma[o + 1], baseLuma[o + 2]);
        if (baseLuma[o] >= 250 && baseLuma[o + 1] >= 250 && baseLuma[o + 2] >= 250) sw++;
        if (baseLuma[o] <= 5 && baseLuma[o + 1] <= 5 && baseLuma[o + 2] <= 5) sb++;
      }
      out.baselineStructureSummary = {
        structureMeanLuminance: Number((sl / sc).toFixed(4)),
        structureWhiteClipFraction: Number((sw / sc).toFixed(6)),
        structureBlackCrushFraction: Number((sb / sc).toFixed(6)),
      };
      return out;
    }, allPairs);

    for (const rec of caseRecords) {
      rec.metricsVsBaseline = statsMap[`vsBaseline:${rec.id}`];
      rec.metricsVsReferences = rec.compareAgainst.map((ref) => ({
        referenceCase: ref,
        ...statsMap[`vsRef:${rec.id}@${ref}`],
      }));
      delete rec.compareAgainst;
    }
    if (illuminationRecord) {
      illuminationRecord.metricsVsBaseline = statsMap['vsBaseline:illumination-on-24-frames'];
    }

    const noiseFloor = statsMap['noiseFloorBaselineBvsA'];
    const nonInertThreshold = Number(Math.max(0.001, noiseFloor.diffFractionGt2 * 3).toFixed(6));
    const nonInert = caseRecords.filter((r) => !r.expectRenderCrash && r.metricsVsBaseline.diffFractionGt2 > nonInertThreshold).map((r) => r.id);
    const inertLike = caseRecords.filter((r) => !r.expectRenderCrash && r.metricsVsBaseline.diffFractionGt2 <= nonInertThreshold).map((r) => r.id);

    const output = {
      schemaVersion: 1,
      spike: 'PR-E0 Mol* 5.14.0 Canvas3D & postprocessing pixel non-inertness',
      issue: 22,
      generatedAt: new Date().toISOString(),
      gitCommit: commit,
      molstarVersion,
      runtime: {
        node: process.version, platform: process.platform, arch: process.arch,
        chromiumExecutable: process.env.E2E_CHROMIUM_PATH, chromiumVersion: browser.version(), port: PORT,
      },
      methodology: {
        structure: 'tests/e2e/fixtures/1hsg.pdb (cartoon representation, fixed camera reset, no selection marks)',
        viewport: { width: W, height: H, deviceScaleFactor: 1 },
        pixelCapture: 'canvas.toDataURL("image/png") from WebGL canvas (Mol* preserveDrawingBuffer=true) after >=4 rendered frames, decoded via browser Image + 2D canvas getImageData',
        baseline: 'Each case resets to deterministic baseline via immer draft setProps then applies its instruction(s). Baseline: multiSample.mode=off; postprocessing.enabled=true with occlusion/shadow/outline/dof/antialiasing/sharpening/bloom all off and background variant horizontalGradient equal colors #808080; renderer ambientIntensity 0.4, ambientColor white, light [{inclination:150,azimuth:320,color:white,intensity:0.6}], exposure 1, backgroundColor 0x808080; cameraFog off; illumination off.',
        diffFractionDefinition: 'Fraction of pixels where max(|dR|,|dG|,|dB|) exceeds threshold (Gt0 / Gt2 / Gt10), channel values in 0..255. meanAbsDelta is mean over pixels of mean(|dR|,|dG|,|dB|).',
        structureMaskDefinition: 'Pixels whose baseline Rec.709 luma differs from the baseline corner background pixel luma by >25 (used for structureMeanLuminanceB and structure clip fractions of image B (the case image; A is the reference)).',
        nonInertCriterion: `diffFractionGt2 > max(0.001, 3 * noiseFloor.diffFractionGt2) = ${nonInertThreshold}`,
        nonInertThreshold,
        structurePixelCount: statsMap.structurePixelCount,
        baselineStructureSummary: statsMap.baselineStructureSummary,
      },
      gpuAndWebGL: meta,
      illuminationPass: {
        isSupportedSignature: 'IlluminationPass.isSupported(webgl: WebGLContext): boolean',
        supportedInThisBrowser: illumSupported,
        isEnabledStaticSignature: 'IlluminationPass.isEnabled(webgl: WebGLContext, props: IlluminationProps): boolean',
        enabledAtMolStarDefaultProps: meta.illuminationEnabledAtDefaults,
      },
      noiseFloorBaselineRepeat: noiseFloor,
      nonInertCasesVsBaseline: nonInert,
      inertLikeCasesVsBaseline: inertLike,
      cases: caseRecords,
      illuminationCase: illuminationRecord,
      selfBaselineCheck: statsMap['selfBaselineCheck'],
      expectedCrashCases: caseRecords.filter((c) => c.expectRenderCrash).map((c) => ({ id: c.id, renderErrorCount: c.renderErrorCount, renderErrorSamples: c.renderErrorSamples })),
      unexpectedPageErrors: pageErrors.filter((e) => {
        const c = caseRecords.find((r) => r.id === e.label && r.expectRenderCrash);
        return !c;
      }),
    };

    if (!existsSync(dirname(OUT_JSON))) mkdirSync(dirname(OUT_JSON), { recursive: true });
    writeFileSync(OUT_JSON, JSON.stringify(output, null, 2) + '\n', 'utf8');
    console.log(`[spike] wrote ${OUT_JSON} (${caseRecords.length} cases)`);
    console.log('[spike] noise floor diffFractionGt2 =', noiseFloor.diffFractionGt2, 'non-inert count =', nonInert.length, 'inert-like =', JSON.stringify(inertLike));
    const unexpected = output.unexpectedPageErrors;
    const crashCase = caseRecords.find((c) => c.expectRenderCrash);
    if (unexpected.length > 0) {
      throw new Error(`Unexpected page errors occurred during spike: ${JSON.stringify(unexpected.slice(0, 5))}`);
    }
    if (crashCase && crashCase.renderErrorCount === 0) {
      throw new Error('Expected partial-setProps SSAO render crash did not occur');
    }
  } finally {
    clearTimeout(watchdog);
    if (browser) await browser.close().catch(() => undefined);
    if (server) await server.close().catch(() => undefined);
    for (const f of [ENTRY_TS, ENTRY_HTML]) {
      if (existsSync(f)) rmSync(f, { force: true });
    }
  }
}

main().catch((err) => {
  console.error('[spike] FAILED:', err);
  process.exitCode = 1;
});
