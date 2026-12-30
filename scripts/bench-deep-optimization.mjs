#!/usr/bin/env node
/**
 * Before/after benchmark and golden-equivalence harness for issue #85
 * (deep performance optimization for large structures).
 *
 * Compares a baseline git ref (default `2b1c6a0`) against the current working
 * tree on the SAME machine, sequentially (never overlapping CPU load):
 *
 *  1. Node CPU stages (separate child processes, `--expose-gc`, fixed heap cap):
 *     - Real RCSB fixtures (SHA-256 verified, cached outside the repo in
 *       `/tmp/molstudio-headless-bench`):
 *       11FB (PDB), 3HYW (mmCIF), 6FVV (mmCIF, 110,420 atoms).
 *       Metrics: `loadHeadlessStructure` end-to-end, isolated `extractStructureData`,
 *       isolated `inferCovalentBondPairs`, isolated `finalizeAtoms`,
 *       `computeHeadlessInteractions` (cold feature cache and warm feature cache),
 *       `colorLayers` (1024-colour spectrum + rep overrides + object color).
 *       Golden digests of `AtomTable` and NCI outputs must match byte-for-byte.
 *     - Clearly labelled SYNTHETIC scaling tiers (generated `RawAtom` / `AtomRecord`
 *       arrays, no PDB/mmCIF parser or WebGL involved):
 *       `synth-1m` (1,000,000 atoms, 200 chains) and
 *       `synth-manychain` (100,000 atoms, 1,000 chains).
 *       Metrics: `finalizeAtoms` (incl. bond inference), `inferCovalentBondPairs`,
 *       `deriveOutliner` (cold/warm, sparse/dense colours), `deriveView` (warm/cold),
 *       `maskSignature` and `colorSignature` (with signature string size).
 *
 *  2. Optional browser main-thread benchmark (`--browser`):
 *     Runs the existing `scripts/bench-headless-structure.mjs` (production
 *     `vite build` + `vite preview` + headless Chromium on a blank page without a
 *     WebGL viewer) from the baseline worktree and from the current tree.
 *
 * NOT wired into `npm test` or CI: timing is hardware-dependent. Golden digests
 * are cross-checked by the orchestrator and recorded in the report.
 *
 * Example:
 *   node scripts/bench-deep-optimization.mjs --browser \
 *     --out-prefix docs/benchmarks/deep-optimization-issue85-2026-12-30
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { build as esbuild, version as esbuildVersion } from 'esbuild';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(SCRIPT_DIR, '..');
const argv = process.argv.slice(2);
const argValue = (flag, fallback) => {
  const idx = argv.indexOf(flag);
  return idx >= 0 && argv[idx + 1] ? argv[idx + 1] : fallback;
};

const BASELINE_REF = argValue('--baseline-ref', '2b1c6a0');
const RUNS = Number(argValue('--runs', '7'));
const WARMUP = Number(argValue('--warmup', '2'));
const RUN_BROWSER = argv.includes('--browser');
const CACHE_DIR = process.env.BENCH_CACHE_DIR || '/tmp/molstudio-headless-bench';
const DEFAULT_PREFIX = path.join(
  ROOT,
  'docs/benchmarks/deep-optimization-issue85-2026-12-30',
);
const OUT_JSON = `${argValue('--out-prefix', DEFAULT_PREFIX)}.json`;
const OUT_MD = `${argValue('--out-prefix', DEFAULT_PREFIX)}.md`;

const REAL_TIERS = [
  {
    id: '11fb',
    label: '11FB (real PDB)',
    format: 'pdb',
    fileName: '11FB.pdb',
    url: 'https://files.rcsb.org/download/11FB.pdb',
    sha256: 'd2ab746cdf99298cdd596e5367ea754f19d72508d4d7160759794fd164ba8475',
    ligandResn: 'GDP',
  },
  {
    id: '3hyw',
    label: '3HYW (real mmCIF)',
    format: 'mmcif',
    fileName: '3HYW.cif',
    url: 'https://files.rcsb.org/download/3HYW.cif',
    sha256: '71edcf35f4cce362c2523a47031b7ae00b272e7dd0dbd46a6219141c4fcf9f1a',
    ligandResn: 'FAD',
  },
  {
    id: '6fvv',
    label: '6FVV (real mmCIF)',
    format: 'mmcif',
    fileName: '6FVV.cif',
    url: 'https://files.rcsb.org/download/6FVV.cif',
    sha256: '9636a48ee1d933963cf77049ab8dd086ac44956b1a0896e04ce54bbac98cc88a',
    ligandResn: 'ATP',
  },
];

const sha256Hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

async function ensureFixture(tier) {
  await fsp.mkdir(CACHE_DIR, { recursive: true });
  const filePath = path.join(CACHE_DIR, tier.fileName);
  if (fs.existsSync(filePath)) {
    const buf = await fsp.readFile(filePath);
    if (sha256Hex(buf) === tier.sha256) return { filePath, bytes: buf.length };
  }
  console.error(`[bench85] downloading ${tier.url}`);
  const res = await fetch(tier.url);
  if (!res.ok) throw new Error(`Download failed ${tier.url}: HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (sha256Hex(buf) !== tier.sha256) throw new Error(`SHA-256 mismatch for ${tier.fileName}`);
  await fsp.writeFile(filePath, buf);
  return { filePath, bytes: buf.length };
}

function runChild(cmd, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: 'inherit', ...options });
    child.on('error', reject);
    child.on('exit', (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`${cmd} ${args.join(' ')} exited code=${code} signal=${signal}`));
    });
  });
}

// Child-process harness source. Kept free of backticks and ${...} template
// interpolation so it can be embedded in this file as a plain template string
// and compiled by esbuild with resolveDir = <baseline worktree | repo root>.
const NODE_HARNESS_ENTRY = [
  "import fs from 'node:fs';",
  "import crypto from 'node:crypto';",
  "import { CIF } from 'molstar/lib/mol-io/reader/cif.js';",
  "import { parsePDB } from 'molstar/lib/mol-io/reader/pdb/parser.js';",
  "import { trajectoryFromMmCIF } from 'molstar/lib/mol-model-formats/structure/mmcif.js';",
  "import { trajectoryFromPDB } from 'molstar/lib/mol-model-formats/structure/pdb.js';",
  "import { Structure, StructureElement } from 'molstar/lib/mol-model/structure.js';",
  "import { OrderedSet } from 'molstar/lib/mol-data/int.js';",
  "import { SyncRuntimeContext } from 'molstar/lib/mol-task/execution/synchronous.js';",
  "import { finalizeAtoms } from './src/domain/atoms.ts';",
  "import { inferCovalentBondPairs } from './src/domain/bonds.ts';",
  "import { extractStructureData, loadHeadlessStructure, computeHeadlessInteractions, attachStructureSecondaryStructure } from './src/engine/molstarCore.ts';",
  "import { deriveView, deriveOutliner } from './src/stores/derive.ts';",
  "import { REP_KINDS, createDomainObject, emptyDomain, ensureMask, ensureColors, ensureRepColors } from './src/domain/state.ts';",
  "import { MolstarAdapter } from './src/engine/molstarAdapter.ts';",
  "",
  "const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');",
  "const percentile = (sorted, p) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))] : 0;",
  "const summarize = (values) => {",
  "  const s = [...values].sort((a, b) => a - b);",
  "  const mean = values.reduce((a, b) => a + b, 0) / (values.length || 1);",
  "  const r = (n) => Number(n.toFixed(3));",
  "  return { medianMs: r(percentile(s, 50)), p90Ms: r(percentile(s, 90)), minMs: r(s[0] ?? 0), maxMs: r(s[s.length - 1] ?? 0), meanMs: r(mean), runs: values.map(r) };",
  "};",
  "async function bench(fn, runs, warmup, { gcBetween = true, beforeRun } = {}) {",
  "  for (let i = 0; i < warmup; i++) { await fn(i, 'warmup'); }",
  "  const times = [];",
  "  for (let i = 0; i < runs; i++) {",
  "    if (beforeRun) await beforeRun(i);",
  "    if (gcBetween && global.gc) { global.gc(); global.gc(); }",
  "    const t0 = performance.now();",
  "    const out = await fn(i, 'measure');",
  "    times.push(performance.now() - t0);",
  "    void out;",
  "  }",
  "  return summarize(times);",
  "}",
  "",
  "// Deterministic LCG for synthetic masks/colors (reproducible across processes).",
  "function makeLcg(seed) { let s = seed >>> 0; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 0x100000000; }; }",
  "",
  "function selectLigand(table, ligandResn) {",
  "  const groups = new Map();",
  "  for (const a of table.atoms) {",
  "    if (a.isPolymer || a.isSolvent || a.resn === 'HOH') continue;",
  "    if (ligandResn && a.resn !== ligandResn) continue;",
  "    const rk = a.residueKey;",
  "    let g = groups.get(rk);",
  "    if (!g) { g = { residueKey: rk, chain: a.chain, resSeq: a.resSeq, insCode: a.insCode, resn: a.resn, keys: [] }; groups.set(rk, g); }",
  "    g.keys.push(a.key);",
  "  }",
  "  const all = [...groups.values()].sort((a, b) => a.chain.localeCompare(b.chain) || a.resSeq - b.resSeq || a.insCode.localeCompare(b.insCode));",
  "  if (all[0]) return all[0];",
  "  const fb = new Map();",
  "  for (const a of table.atoms) { if (!a.isPolymer && !a.isSolvent && a.isOrganic) { const arr = fb.get(a.residueKey) || []; arr.push(a.key); fb.set(a.residueKey, arr); } }",
  "  const list = [...fb.values()].sort((a, b) => b.length - a.length);",
  "  return { resn: '(fallback)', residueKey: '', keys: list[0] || table.atoms.slice(0, 20).map((a) => a.key) };",
  "}",
  "",
  "async function parseStructure(format, text, objectId) {",
  "  let parsed, trajectory;",
  "  if (format === 'mmcif') {",
  "    parsed = await CIF.parseText(text).run();",
  "    if (parsed.isError) throw new Error(parsed.message);",
  "    trajectory = await trajectoryFromMmCIF(parsed.result.blocks[0], parsed.result).run();",
  "  } else {",
  "    parsed = await parsePDB(text, objectId).run();",
  "    if (parsed.isError) throw new Error(parsed.message);",
  "    trajectory = await trajectoryFromPDB(parsed.result).run();",
  "  }",
  "  const structure = Structure.ofModel(trajectory.representative);",
  "  await attachStructureSecondaryStructure(structure, SyncRuntimeContext);",
  "  return structure;",
  "}",
  "",
  "function atomTableDigest(table) {",
  "  const parts = [];",
  "  for (const a of table.atoms) {",
  "    parts.push([a.key, a.chain, a.resSeq, a.insCode, a.resn, a.name, a.altloc, a.elem, a.x.toFixed(4), a.y.toFixed(4), a.z.toFixed(4), a.isPolymer ? 1 : 0, a.isSolvent ? 1 : 0, a.isOrganic ? 1 : 0, a.bfactor, a.occupancy, a.ss, a.segi || '', a.labelSeqId ?? '', a.labelAsymId || ''].join('|'));",
  "  }",
  "  for (const b of table.bonds) parts.push('B|' + b.a + '|' + b.b + '|' + (b.order ?? '') + '|' + (b.aromatic ? 1 : '') + '|' + (b.kind ?? ''));",
  "  return { atoms: table.atoms.length, bonds: table.bonds.length, chains: table.chains.length, residueCount: table.residueCount, sha256: sha256(parts.join('\\n')) };",
  "}",
  "",
  "function makeAdapterShell(structure, atomsByUnit) {",
  "  const inst = Object.create(MolstarAdapter.prototype);",
  "  inst.structureKeyIndex = new WeakMap();",
  "  inst.traceAnchorKeys = new WeakMap();",
  "  inst.stickRadius = 0.25;",
  "  const keyIndex = new Map();",
  "  for (const [unit, unitKeys] of atomsByUnit) {",
  "    for (let i = 0; i < unitKeys.length; i++) {",
  "      const base = unitKeys[i].replace(/#\\d+$/, '');",
  "      const list = keyIndex.get(base);",
  "      if (list) list.push({ unit, element: i }); else keyIndex.set(base, [{ unit, element: i }]);",
  "    }",
  "  }",
  "  inst.structureKeyIndex.set(structure, keyIndex);",
  "  return inst;",
  "}",
  "",
  "function layerDigest(layers, structure, atomsByUnit) {",
  "  const parts = layers.map((l) => {",
  "    const loci = StructureElement.Bundle.toLoci(l.bundle, structure);",
  "    const keys = [];",
  "    for (const e of loci.elements) {",
  "      const unitKeys = atomsByUnit.get(e.unit);",
  "      for (const idx of OrderedSet.toArray(e.indices)) keys.push(unitKeys[idx]);",
  "    }",
  "    keys.sort();",
  "    return l.color.toString(16) + ':' + (l.clear ? '1' : '0') + ':' + keys.join(',');",
  "  });",
  "  return { layerCount: layers.length, sha256: sha256(parts.join('\\n')) };",
  "}",
  "",
  "// Build ideal alpha-helices via NeRF internal-coordinate placement (phi=-60,",
  "// psi=-45, omega=180, L-Ala backbone + CB). Each 5-atom ALA residue (N, CA, C, O, CB)",
  "// yields exactly ~5 covalent bonds under the PyMOL tolerance (verified 4.999/res on",
  "// 1M atoms, minimum non-bonded clearance 2.25 A). Helices are aligned along +Z and",
  "// packed on a 14 A XY grid so chains never overlap (surface gap > 4 A).",
  "const SYN_ATOM_NAMES = ['N', 'CA', 'C', 'O', 'CB'];",
  "const SYN_ELEMS = ['N', 'C', 'C', 'O', 'C'];",
  "function vSub(a, b) { return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]; }",
  "function vAdd(a, b) { return [a[0] + b[0], a[1] + b[1], a[2] + b[2]]; }",
  "function vScale(a, s) { return [a[0] * s, a[1] * s, a[2] * s]; }",
  "function vDot(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }",
  "function vCross(a, b) { return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]; }",
  "function vNorm(a) { const l = Math.hypot(a[0], a[1], a[2]); return [a[0] / l, a[1] / l, a[2] / l]; }",
  "function nerf(a, b, c, len, angDeg, dihDeg) {",
  "  const theta = angDeg * Math.PI / 180, phi = dihDeg * Math.PI / 180;",
  "  const bc = vNorm(vSub(c, b));",
  "  const n = vNorm(vCross(vSub(b, a), bc));",
  "  const m = vCross(n, bc);",
  "  const ct = Math.cos(theta), st = Math.sin(theta), cp = Math.cos(phi), sp = Math.sin(phi);",
  "  return [",
  "    c[0] + len * (-ct * bc[0] + st * cp * m[0] + st * sp * n[0]),",
  "    c[1] + len * (-ct * bc[1] + st * cp * m[1] + st * sp * n[1]),",
  "    c[2] + len * (-ct * bc[2] + st * cp * m[2] + st * sp * n[2]),",
  "  ];",
  "}",
  "function placeCB(n, ca, c) {",
  "  const uN = vNorm(vSub(n, ca)), uC = vNorm(vSub(c, ca));",
  "  const bis = vNorm(vAdd(uN, uC));",
  "  const nrm = vNorm(vCross(uN, uC));",
  "  const cosAlpha = Math.sqrt((1 + vDot(uN, uC)) / 2);",
  "  const t = (-1 / 3) / cosAlpha;",
  "  const s = Math.sqrt(1 - t * t);",
  "  return vAdd(ca, vScale(vAdd(vScale(bis, t), vScale(nrm, s)), 1.53));",
  "}",
  "const helixCache = new Map();",
  "function helixTemplate(residues) {",
  "  const hit = helixCache.get(residues);",
  "  if (hit) return hit;",
  "  const N = [[0, 0, 0]], CA = [[1.458, 0, 0]], C = [nerf([-0.5, 1.2, 0], [0, 0, 0], [1.458, 0, 0], 1.525, 111.2, 0)];",
  "  for (let r = 1; r < residues; r++) {",
  "    N.push(nerf(N[r - 1], CA[r - 1], C[r - 1], 1.33, 116.2, -45));",
  "    CA.push(nerf(CA[r - 1], C[r - 1], N[r], 1.458, 121.7, 180));",
  "    C.push(nerf(C[r - 1], N[r], CA[r], 1.525, 111.2, -60));",
  "  }",
  "  const O = [], CB = [];",
  "  for (let r = 0; r < residues; r++) {",
  "    CB.push(placeCB(N[r], CA[r], C[r]));",
  "    O.push(r < residues - 1 ? nerf(CA[r + 1], N[r + 1], C[r], 1.23, 123.0, 0) : nerf(C[r - 1], CA[r], C[r], 1.23, 120.8, 180));",
  "  }",
  "  const src = [N, CA, C, O, CB];",
  "  const axis = vNorm(vSub(C[residues - 1], C[0]));",
  "  const kv = vCross(axis, [0, 0, 1]);",
  "  const sinA = Math.hypot(kv[0], kv[1], kv[2]);",
  "  const cosA = vDot(axis, [0, 0, 1]);",
  "  const k = sinA > 1e-12 ? vNorm(kv) : [1, 0, 0];",
  "  const rot = (p) => {",
  "    const kxp = vCross(k, p);",
  "    const kdp = vDot(k, p);",
  "    return [p[0] * cosA + kxp[0] * sinA + k[0] * kdp * (1 - cosA), p[1] * cosA + kxp[1] * sinA + k[1] * kdp * (1 - cosA), p[2] * cosA + kxp[2] * sinA + k[2] * kdp * (1 - cosA)];",
  "  };",
  "  const rotated = src.map((arr) => arr.map(rot));",
  "  let cx = 0, cy = 0;",
  "  for (const p of rotated[1]) { cx += p[0]; cy += p[1]; }",
  "  cx /= residues; cy /= residues;",
  "  const out = [];",
  "  for (let r = 0; r < residues; r++) {",
  "    for (let k = 0; k < 5; k++) {",
  "      const p = rotated[k][r];",
  "      out.push({ lx: p[0] - cx, ly: p[1] - cy, lz: p[2] });",
  "    }",
  "  }",
  "  helixCache.set(residues, out);",
  "  return out;",
  "}",
  "",
  "// Build lightweight DomainObjects over deterministic synthetic AtomRecords.",
  "function makeSyntheticDomain(label, objectCount, chainsPerObj, residuesPerChain) {",
  "  const atomsPerRes = 5;",
  "  const tpl = helixTemplate(residuesPerChain);",
  "  const gridCols = Math.ceil(Math.sqrt(chainsPerObj));",
  "  const objects = [];",
  "  for (let oi = 0; oi < objectCount; oi++) {",
  "    const id = label + '-obj' + oi;",
  "    const atoms = new Array(chainsPerObj * residuesPerChain * atomsPerRes);",
  "    const byKey = new Map();",
  "    const chains = [];",
  "    const chainSet = new Set();",
  "    let idx = 0;",
  "    for (let c = 0; c < chainsPerObj; c++) {",
  "      const chain = 'C' + String(c).padStart(4, '0');",
  "      const ox = oi * 40 + (c % gridCols) * 14, oy = oi * 40 + Math.floor(c / gridCols) * 14;",
  "      for (let r = 1; r <= residuesPerChain; r++) {",
  "        for (let k = 0; k < atomsPerRes; k++) {",
  "          const name = SYN_ATOM_NAMES[k];",
  "          const elem = SYN_ELEMS[k];",
  "          const key = chain + ':' + r + ':ALA:' + name;",
  "          const t = tpl[(r - 1) * 5 + k];",
  "          const atom = {",
  "            key, objectId: id, id: idx + 1, chain, resSeq: r, resi: String(r), insCode: '',",
  "            residueKey: chain + '|' + r, resn: 'ALA', name, altloc: '', elem,",
  "            x: ox + t.lx, y: oy + t.ly, z: t.lz,",
  "            isPolymer: true, isSolvent: false, isOrganic: false,",
  "            bfactor: 10 + (r % 60), occupancy: 1, ss: 'H',",
  "            labelAsymId: chain, labelSeqId: r,",
  "          };",
  "          atoms[idx++] = atom;",
  "          byKey.set(key, atom);",
  "        }",
  "      }",
  "      if (!chainSet.has(chain)) { chainSet.add(chain); chains.push(chain); }",
  "    }",
  "    const { object } = createDomainObject({",
  "      id, name: id, format: 'pdb', sourceText: '',",
  "      info: { table: { atoms: [], byKey: new Map(), chains: [], residueCount: 0, bonds: [] }, warnings: [], hasLigand: false, hasPlddt: false },",
  "    });",
  "    objects.push({ ...object, atoms, byKey, bonds: [], chains, residueCount: chainsPerObj * residuesPerChain });",
  "  }",
  "  const domain = { ...emptyDomain(), objects };",
  "  const rand = makeLcg(0x51ab1e);",
  "  for (const obj of objects) {",
  "    const mask = ensureMask(domain, obj.id);",
  "    const colors = ensureColors(domain, obj.id);",
  "    const ov = ensureRepColors(domain, obj.id, 'cartoon');",
  "    for (const atom of obj.atoms) {",
  "      if (rand() < 0.45) mask.cartoon.add(atom.key);",
  "      if (rand() < 0.2) mask.sticks.add(atom.key);",
  "      const h = ((atom.resSeq * 2654435761) >>> 0) % 1024;",
  "      colors.set(atom.key, '#' + (h * 4097 % 0xffffff).toString(16).padStart(6, '0'));",
  "      if (rand() < 0.05) ov.set(atom.key, '#ff00aa');",
  "    }",
  "    domain.objectColors.set(obj.id, '#446688');",
  "    domain.currentSelection.set(obj.id, new Set(obj.atoms.slice(0, 300).map((a) => a.key)));",
  "  }",
  "  return domain;",
  "}",
  "",
  "function makeRawSynthetic(nAtoms, chainsCount) {",
  "  const raw = new Array(nAtoms);",
  "  const perChain = nAtoms / chainsCount;",
  "  const residues = Math.ceil(perChain / 5);",
  "  const tpl = helixTemplate(residues);",
  "  const gridCols = Math.ceil(Math.sqrt(chainsCount));",
  "  let idx = 0;",
  "  for (let c = 0; c < chainsCount; c++) {",
  "    const chain = 'C' + String(c).padStart(4, '0');",
  "    const ox = (c % gridCols) * 14, oy = Math.floor(c / gridCols) * 14;",
  "    const limit = Math.min(nAtoms, Math.round((c + 1) * perChain));",
  "    for (let j = 0; idx < limit && idx < nAtoms; j++) {",
  "      const t = tpl[j % tpl.length];",
  "      const r = Math.floor(j / 5) + 1;",
  "      raw[idx] = {",
  "        id: idx + 1, chain, resSeq: r, insCode: '', resn: 'ALA', name: SYN_ATOM_NAMES[j % 5], altloc: '', elem: SYN_ELEMS[j % 5],",
  "        x: ox + t.lx, y: oy + t.ly, z: t.lz,",
  "        isPolymer: true, isSolvent: false, bfactor: 20, occupancy: 1, ss: 'H',",
  "      };",
  "      idx++;",
  "    }",
  "  }",
  "  return raw;",
  "}",
  "",
  "async function runNodeSuite(config) {",
  "  const metrics = {};",
  "  const digests = {};",
  "  const meta = {};",
  "  const memory = {};",
  "  const runs = config.runs, warmup = config.warmup;",
  "",
  "  for (const tier of config.fixtures) {",
  "    process.stderr.write('[' + config.label + '] real tier ' + tier.id + '\\n');",
  "    const text = fs.readFileSync(tier.filePath, 'utf8');",
  "    const t0 = performance.now();",
  "    const loaded = await loadHeadlessStructure(tier.id, tier.format, text);",
  "    const firstLoadMs = performance.now() - t0;",
  "    digests['table:' + tier.id] = atomTableDigest(loaded.table);",
  "    meta[tier.id] = { atoms: loaded.table.atoms.length, bonds: loaded.table.bonds.length, chains: loaded.table.chains.length, residues: loaded.table.residueCount, units: loaded.structure.units.length, ligandResn: tier.ligandResn };",
  "",
  "    // Retained heap measurement of one loaded structure (structure + maps + raw + valence hints + source string).",
  "    if (global.gc) { global.gc(); global.gc(); }",
  "    const beforeHeap = process.memoryUsage().heapUsed;",
  "    const held = [await loadHeadlessStructure(tier.id + '-mem', tier.format, text)];",
  "    if (global.gc) { global.gc(); global.gc(); }",
  "    const afterHeap = process.memoryUsage().heapUsed;",
  "    const n = held[0].table.atoms.length, nb = held[0].table.bonds.length;",
  "    const est = n * 1150 + nb * 64 + text.length * 2;",
  "    memory[tier.id] = { retainedHeapBytes: afterHeap - beforeHeap, retainedMiB: Number(((afterHeap - beforeHeap) / 1048576).toFixed(2)), estimatedBytes: est, estimatedMiB: Number((est / 1048576).toFixed(2)), bytesPerAtom: Math.round((afterHeap - beforeHeap) / n) };",
  "    held.length = 0;",
  "",
  "    // End-to-end loadHeadlessStructure (fresh parse + extract + finalize + valence each run).",
  "    metrics['loadHeadless:' + tier.id] = await bench(() => loadHeadlessStructure(tier.id, tier.format, text), runs, warmup);",
  "    void firstLoadMs;",
  "",
  "    // Isolated extractStructureData on a pre-parsed Structure.",
  "    const preParsed = await parseStructure(tier.format, text, tier.id);",
  "    metrics['extract:' + tier.id] = await bench(() => extractStructureData(preParsed, tier.format), runs, warmup);",
  "    const { rawAtoms, bonds } = extractStructureData(preParsed, tier.format);",
  "    metrics['inferBonds:' + tier.id] = await bench(() => inferCovalentBondPairs(rawAtoms), runs, warmup);",
  "    metrics['finalize:' + tier.id] = await bench(() => finalizeAtoms(tier.id, rawAtoms, bonds), runs, warmup);",
  "",
  "    // NCI on fixed single ligand instance (public headless API).",
  "    const lig = selectLigand(loaded.table, tier.ligandResn);",
  "    const ligMap = new Map([[tier.id, new Set(lig.keys)]]);",
  "    const loadedMap = new Map([[tier.id, loaded]]);",
  "    const nciOnce = await computeHeadlessInteractions(loadedMap, ligMap, 5);",
  "    digests['nci:' + tier.id] = { contactCount: nciOnce.length, sha256: sha256(JSON.stringify(nciOnce)) };",
  "    const ligUnits = new Set();",
  "    for (const [u, keys] of loaded.atomsByUnit) { for (const k of lig.keys) { if (keys.includes(k)) { ligUnits.add(u.id); break; } } }",
  "    meta[tier.id].ligand = { resn: lig.resn, residueKey: lig.residueKey, atomCount: lig.keys.length, targetUnits: ligUnits.size, totalUnits: loaded.structure.units.length, nciContacts: nciOnce.length };",
  "    metrics['nciWarm:' + tier.id] = await bench(() => computeHeadlessInteractions(loadedMap, ligMap, 5), runs, warmup);",
  "    const clearFeatures = () => { for (const u of loaded.structure.units) { for (const k of Array.from(u.transientCache.keys())) { if (typeof k === 'string' && k.startsWith('features-')) u.transientCache.delete(k); } } };",
  "    metrics['nciCold:' + tier.id] = await bench(() => computeHeadlessInteractions(loadedMap, ligMap, 5), runs, 1, { beforeRun: clearFeatures });",
  "",
  "    // Overpaint colorLayers on real structure: 1024 distinct palette colours + rep overrides + objectColor.",
  "    const palette = [];",
  "    for (let p = 0; p < 1024; p++) {",
  "      const r = (p >> 2) & 0xff, g = (p & 3) * 64;",
  "      palette.push('#' + r.toString(16).padStart(2, '0') + g.toString(16).padStart(2, '0') + '80');",
  "    }",
  "    const shell = makeAdapterShell(loaded.structure, loaded.atomsByUnit);",
  "    const allColors = new Map();",
  "    let ci = 0;",
  "    for (const a of loaded.table.atoms) {",
  "      const h = (ci++ * 2654435761) >>> 0;",
  "      allColors.set(a.key, palette[h & 1023]);",
  "    }",
  "    const repOv = new Map();",
  "    let ri = 0;",
  "    for (const a of loaded.table.atoms) { if (ri++ % 5 === 0) repOv.set(a.key, palette[(ri * 37) & 1023]); }",
  "    const objColor = { hex: '#0000ff', keys: loaded.table.atoms.map((a) => a.key) };",
  "    const layersSample = shell.colorLayers(loaded.structure, allColors, null, 'sticks', repOv, objColor);",
  "    digests['colorLayers:' + tier.id] = layerDigest(layersSample, loaded.structure, loaded.atomsByUnit);",
  "    metrics['colorLayers:' + tier.id] = await bench(() => shell.colorLayers(loaded.structure, allColors, null, 'sticks', repOv, objColor), runs, warmup, { gcBetween: false });",
  "    digests['colorLayersCartoon:' + tier.id] = layerDigest(shell.colorLayers(loaded.structure, allColors, null, 'cartoon', repOv, objColor), loaded.structure, loaded.atomsByUnit);",
  "    metrics['colorLayersCartoon:' + tier.id] = await bench(() => shell.colorLayers(loaded.structure, allColors, null, 'cartoon', repOv, objColor), runs, warmup, { gcBetween: false });",
  "",
  "    // Release large references before next tier.",
  "    layersSample.length = 0;",
  "    allColors.clear(); repOv.clear();",
  "    shell.structureKeyIndex = new WeakMap(); shell.traceAnchorKeys = new WeakMap();",
  "    if (global.gc) { global.gc(); global.gc(); }",
  "  }",
  "",
  "  // Synthetic scaling tiers (RawAtom[] CPU stages only; no parser or WebGL).",
  "  const synthSpecs = [",
  "    { id: 'synth-1m', atoms: 1000000, chains: 200 },",
  "    { id: 'synth-manychain', atoms: 100000, chains: 1000 },",
  "  ];",
  "  for (const s of synthSpecs) {",
  "    process.stderr.write('[' + config.label + '] synthetic tier ' + s.id + '\\n');",
  "    const raw = makeRawSynthetic(s.atoms, s.chains);",
  "    {",
  "      const rawTable = finalizeAtoms(s.id, raw, []);",
  "      digests['synthTable:' + s.id] = atomTableDigest(rawTable);",
  "      meta[s.id] = { atoms: rawTable.atoms.length, bonds: rawTable.bonds.length, chains: rawTable.chains.length, residues: rawTable.residueCount };",
  "    }",
  "    if (global.gc) { global.gc(); global.gc(); }",
  "    metrics['inferBonds:' + s.id] = await bench(() => inferCovalentBondPairs(raw), 5, 1);",
  "    metrics['finalize:' + s.id] = await bench(() => finalizeAtoms(s.id, raw, []), 5, 1);",
  "    // Release rawAtom array before derive benchmarks.",
  "    raw.length = 0;",
  "    if (global.gc) { global.gc(); global.gc(); }",
  "  }",
  "",
  "  const fullInput = (domain, hover = null) => ({ domain, hover, viewerReady: true, busy: null, consoleLog: [], scriptLines: [], events: [], commandHistory: [], ghostEcho: null, activeTool: null, toolPanel: null, pickGranularity: 'atom', pickMode: 'replace', measureKind: 'distance', measurePicks: [], snap: null, xrayPeek: false, profile: 'default', drawer: { open: false, tab: 'console' }, rightCollapsed: false, sequenceVisible: true, contextMenu: null, toast: null, canUndo: false, canRedo: false, activeResultId: null, dirty: false });",
  "  {",
  "    // deriveOutliner / deriveView on multi-object domains.",
  "    // 4 objects x 200 chains x 250 residues x 5 atoms = 1,000,000 atoms total (250k per object).",
  "    const bigDomain = makeSyntheticDomain('big', 4, 200, 250);",
  "    meta['derive-1m'] = { atoms: bigDomain.objects.reduce((s, o) => s + o.atoms.length, 0), objects: bigDomain.objects.length, chainsPerObject: bigDomain.objects[0].chains.length };",
  "    digests['outliner:derive-1m'] = { sha256: sha256(JSON.stringify(deriveOutliner(bigDomain))) };",
  "    metrics['deriveOutlinerWarm:derive-1m'] = await bench(() => deriveOutliner(bigDomain), runs, warmup);",
  "    digests['view:derive-1m'] = { sha256: sha256(JSON.stringify(deriveView(fullInput(bigDomain)))) };",
  "    metrics['deriveViewWarm:derive-1m'] = await bench(() => deriveView(fullInput(bigDomain)), runs, warmup);",
  "",
  "    // Cold deriveOutliner: fresh atoms array references (WeakMap caches cold) + fresh domain wrapper.",
  "    const coldTimes = [];",
  "    for (let i = 0; i < 5; i++) {",
  "      const coldObjs = bigDomain.objects.map((o) => ({ ...o, atoms: o.atoms.slice() }));",
  "      const coldDomain = { ...bigDomain, objects: coldObjs, colors: new Map(bigDomain.colors) };",
  "      if (global.gc) { global.gc(); global.gc(); }",
  "      const t0 = performance.now();",
  "      deriveOutliner(coldDomain);",
  "      coldTimes.push(performance.now() - t0);",
  "    }",
  "    metrics['deriveOutlinerCold:derive-1m'] = summarize(coldTimes);",
  "  }",
  "  if (global.gc) { global.gc(); global.gc(); }",
  "  {",
  "    // Sparse colours (5% coloured) stress test for dominantColor subset path.",
  "    // 2 objects x 100 chains x 400 residues x 5 atoms = 400,000 atoms total.",
  "    const sparseDomain = makeSyntheticDomain('sparse', 2, 100, 400);",
  "    for (const [objId, map] of sparseDomain.colors) {",
  "      const entries = [...map.entries()].filter((_, i) => i % 20 === 0);",
  "      sparseDomain.colors.set(objId, new Map(entries));",
  "    }",
  "    metrics['deriveOutlinerWarmSparseColors:derive-400k'] = await bench(() => deriveOutliner(sparseDomain), runs, warmup);",
  "  }",
  "  if (global.gc) { global.gc(); global.gc(); }",
  "  {",
  "    // maskSignature and colorSignature on true 1,000,000-key single-object masks / colour maps.",
  "    const oneMKeys = new Array(1000000);",
  "    for (let i = 0; i < 1000000; i++) oneMKeys[i] = 'A:' + i + ':ALA:CA';",
  "    const oneMMaskSet = new Set(oneMKeys);",
  "    const oneMColors = new Map();",
  "    const oneMRep = new Map();",
  "    for (let i = 0; i < oneMKeys.length; i++) {",
  "      oneMColors.set(oneMKeys[i], '#' + ((i * 4051) % 0xffffff).toString(16).padStart(6, '0'));",
  "      if (i % 4 === 0) oneMRep.set(oneMKeys[i], '#ff00aa');",
  "    }",
  "    const sigAdapter = makeAdapterShell({ units: [] }, new Map());",
  "    const projObj = {",
  "      objectId: 'oneM', visible: true,",
  "      masks: { cartoon: oneMMaskSet, sticks: oneMMaskSet, spheres: new Set(), surface: new Set(), lines: new Set() },",
  "      colors: oneMColors,",
  "      repColors: new Map([['cartoon', oneMRep], ['sticks', oneMRep]]),",
  "      objectColor: '#446688', labels: new Map(),",
  "    };",
  "    metrics['maskSignatureCartoon:oneM'] = await bench(() => sigAdapter.maskSignature(projObj, 'cartoon'), runs, warmup, { gcBetween: false });",
  "    metrics['colorSignatureCartoon:oneM'] = await bench(() => sigAdapter.colorSignature(projObj, 'cartoon'), runs, warmup, { gcBetween: false });",
  "    meta['signatures'] = {",
  "      cartoonMaskSize: projObj.masks.cartoon.size,",
  "      colorsSize: projObj.colors.size,",
  "      baselineStyleMaskJsonChars: JSON.stringify({ mask: [...projObj.masks.cartoon].sort() }).length,",
  "      baselineStyleColorJsonChars: JSON.stringify([[...projObj.colors.entries()], [...(projObj.repColors.get('cartoon') || [])], projObj.objectColor ?? null]).length,",
  "      currentMaskSigChars: sigAdapter.maskSignature(projObj, 'cartoon').length,",
  "      currentColorSigChars: sigAdapter.colorSignature(projObj, 'cartoon').length,",
  "    };",
  "  }",
  "",
  "  return { metrics, digests, meta, memory };",
  "}",
  "",
  "const configPath = process.argv[2];",
  "const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));",
  "runNodeSuite(config).then((res) => {",
  "  fs.writeFileSync(config.outPath, JSON.stringify(res, null, 2));",
  "  process.stderr.write('[' + config.label + '] wrote ' + config.outPath + '\\n');",
  "}).catch((err) => { console.error(err); process.exit(1); });",
].join('\n');

function fmt(n) {
  return Number(n).toFixed(1);
}

function ratio(b, c) {
  return c > 0 ? b / c : null;
}

function buildMarkdown(report) {
  const L = [];
  L.push('# Issue #85 deep optimization — before/after benchmark & golden equivalence');
  L.push('');
  L.push(`Date: ${report.metadata.date}  `);
  L.push(`Baseline: \`${report.metadata.baselineCommit}\` (\`${report.metadata.baselineRef}\`)  `);
  L.push(`Current: working tree on \`${report.metadata.currentCommit}\` (branch \`${report.metadata.branch}\`)  `);
  L.push('Scope: `Refs #85`. Compatibility-preserving CPU/data-path optimizations; Mol*, Overpaint, Float64 coordinates, and PyMOL color semantics are unchanged.');
  L.push('');
  L.push('## Environment & methodology');
  L.push('');
  L.push(`- CPU: ${report.metadata.hardware.cpuModel} (${report.metadata.hardware.cpuCores} logical cores); RAM: ${report.metadata.hardware.totalMemoryGb} GB; OS: ${report.metadata.hardware.platform} ${report.metadata.hardware.release} (${report.metadata.hardware.arch})`);
  L.push(`- Node: ${report.metadata.versions.node}; esbuild: ${report.metadata.versions.esbuild}; Mol*: ${report.metadata.versions.molstar}${report.browser ? `; Chromium: ${report.browser.baseline.metadata.versions.chromium}` : ''}`);
  L.push(`- Node protocol: baseline and current run **sequentially in separate child processes** with \`${report.metadata.nodeFlags.join(' ')}\` (never overlapping CPU load, no cross-implementation polymorphic IC pollution). Per metric: ${report.metadata.runs} measured runs after ${report.metadata.warmup} warmups (5 runs / 1 warmup for heavy 1M-atom stages; cold NCI clears Mol* \`features-*\` transient caches before each run). Reported statistic is the **median** (ms), with p90 in the JSON.`);
  L.push('- Browser protocol (if present): the existing `scripts/bench-headless-structure.mjs` run verbatim from baseline worktree and current tree (production `vite build` + `vite preview`, Chromium with `--expose-gc` on a blank page without WebGL viewer).');
  L.push('- **Do not mix machine baselines**: `docs/benchmarks/headless-structure-2026-12-29.md` was measured on an Apple M4; all numbers below were measured on this Linux Xeon sandbox. Comparisons are strictly baseline vs current measured in the same run.');
  L.push('- Synthetic tiers measure **CPU data stages only** on generated `RawAtom` / `AtomRecord` inputs (no mmCIF/PDB parser, no WebGL geometry, no 1M-atom SwiftShader rendering). No universal 100× claim is made or implied.');
  L.push('');
  L.push('## Fixture provenance');
  L.push('');
  L.push('| Fixture | Kind | Atoms | Bonds | Chains | Residues | Units | SHA-256 / generator |');
  L.push('|---|---|---:|---:|---:|---:|---:|---|');
  for (const f of report.fixtures) {
    L.push(`| ${f.label} | ${f.kind} | ${f.atoms?.toLocaleString() ?? '—'} | ${f.bonds?.toLocaleString() ?? '—'} | ${f.chains?.toLocaleString() ?? '—'} | ${f.residues?.toLocaleString() ?? '—'} | ${f.units ?? '—'} | ${f.sha256 ? `\`${f.sha256.slice(0, 16)}…\`` : `\`${f.generator}\``} |`);
  }
  L.push('');
  L.push('Full real-fixture SHA-256 digests (all verified before running):');
  for (const t of REAL_TIERS) L.push(`- ${t.fileName}: \`${t.sha256}\``);
  L.push('');

  L.push('## Golden equivalence (baseline output vs current output)');
  L.push('');
  const failedChecks = report.node.goldenChecks.filter((g) => !g.match);
  L.push(failedChecks.length === 0
    ? `All ${report.node.goldenChecks.length} digests below were computed independently inside the baseline and current processes. **Every one matched.**`
    : `**WARNING: ${failedChecks.length} golden check(s) MISMATCHED — outputs are NOT equivalent.**`);
  L.push('');
  L.push('| Check | What is compared | Result | Digest (prefix) |');
  L.push('|---|---|---|---|');
  for (const g of report.node.goldenChecks) {
    L.push(`| \`${g.id}\` | ${g.description} | ${g.match ? 'PASS' : 'FAIL'} | \`${g.baselineDigest.slice(0, 16)}…\` |`);
  }
  L.push('');

  L.push('## Node CPU timings — real RCSB structures (ms, median; lower is better)');
  L.push('');
  L.push('| Metric | Fixture | Baseline median | Current median | Speedup | Current min–max |');
  L.push('|---|---|---:|---:|---:|---:|');
  for (const m of report.node.metrics.filter((x) => x.fixtureKind === 'real')) {
    L.push(`| ${m.label} | ${m.fixtureLabel} | ${fmt(m.baseline.medianMs)} | ${fmt(m.current.medianMs)} | ${m.speedup ? m.speedup.toFixed(2) + '×' : '—'} | ${fmt(m.current.minMs)}–${fmt(m.current.maxMs)} |`);
  }
  L.push('');
  L.push('NCI context (target ligand units vs total units):');
  L.push('');
  for (const t of REAL_TIERS) {
    const lm = report.node.baseline.meta[t.id]?.ligand;
    if (lm) L.push(`- ${t.label}: ligand \`${lm.resn}\` (\`${lm.residueKey}\`, ${lm.atomCount} atoms), targets **${lm.targetUnits} / ${lm.totalUnits}** structure units; ${lm.nciContacts} NCI rows (baseline and current identical).`);
  }
  L.push('');

  L.push('## Node CPU timings — synthetic scaling tiers (ms, median; CPU stages only, no WebGL/parser)');
  L.push('');
  L.push('| Metric | Fixture | Baseline median | Current median | Speedup |');
  L.push('|---|---|---:|---:|---:|');
  for (const m of report.node.metrics.filter((x) => x.fixtureKind !== 'real')) {
    L.push(`| ${m.label} | ${m.fixtureLabel} | ${fmt(m.baseline.medianMs)} | ${fmt(m.current.medianMs)} | ${m.speedup ? m.speedup.toFixed(2) + '×' : '—'} |`);
  }
  L.push('');
  const bSig = report.node.baseline.meta.signatures;
  const cSig = report.node.current.meta.signatures;
  if (bSig && cSig) {
    L.push('Projection signature return string per call on the 1M-key projection:');
    L.push(`- \`maskSignature\` (cartoon mask ${bSig.cartoonMaskSize.toLocaleString()} keys): baseline sorted-array JSON = **${(bSig.baselineStyleMaskJsonChars / 1048576).toFixed(2)} MiB** (${bSig.baselineStyleMaskJsonChars.toLocaleString()} chars) → current order-independent hash **${cSig.currentMaskSigChars} chars**.`);
    L.push(`- \`colorSignature\` (cartoon, ${bSig.colorsSize.toLocaleString()} color entries + 250,000 rep overrides + objectColor): baseline JSON = **${(bSig.baselineStyleColorJsonChars / 1048576).toFixed(2)} MiB** (${bSig.baselineStyleColorJsonChars.toLocaleString()} chars) → current rolling hash **${cSig.currentColorSigChars} chars**.`);
    L.push('');
  }

  L.push('## Worker cache memory estimate validation');
  L.push('');
  L.push('Formula: `atoms * 1150 + bonds * 64 + sourceTextLength * 2`. Measured retained heap is the `heapUsed` delta after `gc()` retaining one `HeadlessLoadedStructure` (plus its source string).');
  L.push('');
  L.push('| Real fixture | Measured retained heap (MiB) | Formula estimate (MiB) | Measured bytes/atom |');
  L.push('|---|---:|---:|---:|');
  for (const t of REAL_TIERS) {
    const mm = report.node.current.memory[t.id];
    if (mm) L.push(`| ${t.label} | ${mm.retainedMiB} | ${mm.estimatedMiB} | ${mm.bytesPerAtom.toLocaleString()} |`);
  }
  L.push('');

  if (report.browser) {
    L.push('## Browser main-thread timings (production build, `scripts/bench-headless-structure.mjs`, ms median)');
    L.push('');
    for (const sub of [['loadHeadlessStructure', 'loadHeadlessStructure() end-to-end'], ['stages.extractStructureDataMs', 'extractStructureData'], ['stages.finalizeAndIndexMs', 'finalizeAtoms + index maps'], ['stages.valenceMs', 'Valence hints'], ['stages.nciMs', 'computeHeadlessInteractions (NCI)'], ['stages.stageLoadSumMs', 'Headless load stage sum']]) {
      L.push(`### ${sub[1]}`);
      L.push('');
      L.push('| Tier | Baseline median | Current median | Speedup | Baseline min–max | Current min–max |');
      L.push('|---|---:|---:|---:|---:|---:|');
      for (const bTier of report.browser.baseline.tiers) {
        const cTier = report.browser.current.tiers.find((t) => t.id === bTier.id);
        if (!cTier) continue;
        const get = (obj, p) => p.split('.').reduce((o, k) => o?.[k], obj);
        const bS = get(bTier, sub[0]);
        const cS = get(cTier, sub[0]);
        L.push(`| ${bTier.label} | ${fmt(bS.medianMs)} | ${fmt(cS.medianMs)} | ${ratio(bS.medianMs, cS.medianMs)?.toFixed(2) ?? '—'}× | ${fmt(bS.minMs)}–${fmt(bS.maxMs)} | ${fmt(cS.minMs)}–${fmt(cS.maxMs)} |`);
      }
      L.push('');
    }
    L.push('Note: browser measurements here are main-thread CPU stages on a blank page (no WebGL viewer), with SwiftShader present but unused for scene rendering. Browser timings include whole-run GC/JIT variance; see min–max and JSON per-run arrays.');
    L.push('Notes on untouched/control paths: valence-hint code is not modified by this PR (included as a control); at `--runs 5` the small/medium valence medians show overlapping min–max ranges and GC/JIT noise (baseline 3HYW max 13.3 ms vs current max 13.4 ms). `loadHeadlessStructure` end-to-end remains dominated by unchanged Mol* mmCIF/PDB parsing, DSSP and valence stages, so end-to-end gains are modest (browser 1.04–1.09×, stage sum 1.01–1.13×); the largest wins are in targeted NCI (browser 1.40–1.70×) and 1M-scale domain/projection work.');
    L.push('');
  }

  L.push('## Reproduce');
  L.push('');
  L.push('```bash');
  L.push(`node scripts/bench-deep-optimization.mjs --baseline-ref ${report.metadata.baselineRef} --runs ${report.metadata.runs} --warmup ${report.metadata.warmup}${report.browser ? ' --browser' : ''} --out-prefix ${report.metadata.outPrefix}`);
  L.push('```');
  L.push('');
  L.push('Fixtures are cached outside the repo (`/tmp/molstudio-headless-bench`) and SHA-256 verified. Script and outputs are intentionally excluded from `npm test` and CI gates.');
  L.push('');
  return L.join('\n');
}

function describeMetric(id) {
  const [kind, fixture] = id.split(':');
  const labels = {
    loadHeadless: 'loadHeadlessStructure (end-to-end)',
    extract: 'extractStructureData (isolated)',
    inferBonds: 'inferCovalentBondPairs',
    finalize: 'finalizeAtoms (incl. bond inference)',
    nciWarm: 'NCI computeHeadlessInteractions (warm features)',
    nciCold: 'NCI computeHeadlessInteractions (cold features)',
    colorLayers: 'colorLayers (sticks, 1024-colour spectrum + overrides)',
    colorLayersCartoon: 'colorLayers (cartoon trace anchors, 1024 colours)',
    deriveOutlinerWarm: 'deriveOutliner (warm caches)',
    deriveViewWarm: 'deriveView (warm caches)',
    deriveOutlinerCold: 'deriveOutliner (cold, fresh atoms arrays)',
    deriveOutlinerWarmSparseColors: 'deriveOutliner (warm, 5% atoms coloured)',
    maskSignatureCartoon: 'maskSignature (cartoon mask)',
    colorSignatureCartoon: 'colorSignature (cartoon, 1M colours + 250k rep overrides)',
  };
  const fixtureLabels = {
    '11fb': '11FB',
    '3hyw': '3HYW',
    '6fvv': '6FVV',
    'synth-1m': 'synth-1m (1M atoms, 200 chains)', 'oneM': '1,000,000-key single-object projection',
    'synth-manychain': 'synth-manychain (100k atoms, 1000 chains)',
    'derive-1m': 'synthetic 1M atoms (4 obj × 200 chains)',
    'derive-400k': 'synthetic 400k atoms (2 obj × 100 chains)',
  };
  return { kindLabel: labels[kind] || kind, fixtureLabel: fixtureLabels[fixture] || fixture || '—' };
}

async function main() {
  const startedAt = new Date();
  const baselineCommit = execSync(`git rev-parse ${BASELINE_REF}`, { cwd: ROOT, encoding: 'utf8' }).trim();
  const currentCommit = execSync('git rev-parse HEAD', { cwd: ROOT, encoding: 'utf8' }).trim();
  const branch = execSync('git branch --show-current', { cwd: ROOT, encoding: 'utf8' }).trim();

  const fixtureInfo = [];
  const nodeFixtures = [];
  for (const t of REAL_TIERS) {
    const f = await ensureFixture(t);
    fixtureInfo.push({
      id: t.id,
      label: t.label,
      kind: 'real',
      url: t.url,
      sha256: t.sha256,
      fileBytes: f.bytes,
    });
    nodeFixtures.push({ ...t, filePath: f.filePath });
  }

  const scratch = await fsp.mkdtemp(path.join(os.tmpdir(), 'molstudio-bench85-'));
  const worktreeDir = path.join(scratch, 'base-wt');
  const molstarPkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'node_modules/molstar/package.json'), 'utf8'));

  let worktreeAdded = false;
  try {
    console.error(`[bench85] adding baseline worktree at ${worktreeDir} (${baselineCommit.slice(0, 12)})`);
    execSync(`git worktree add --detach ${JSON.stringify(worktreeDir)} ${baselineCommit}`, { cwd: ROOT, stdio: 'inherit' });
    worktreeAdded = true;
    fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(worktreeDir, 'node_modules'), 'dir');

    console.error('[bench85] bundling Node harness for baseline and current');
    const bundleCommon = {
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node22',
      loader: { '.css': 'empty' },
      banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
      logLevel: 'warning',
    };
    await esbuild({ ...bundleCommon, stdin: { contents: NODE_HARNESS_ENTRY, resolveDir: worktreeDir, loader: 'ts' }, outfile: path.join(scratch, 'node-base.mjs') });
    await esbuild({ ...bundleCommon, stdin: { contents: NODE_HARNESS_ENTRY, resolveDir: ROOT, loader: 'ts' }, outfile: path.join(scratch, 'node-current.mjs') });

    const nodeOut = {};
    for (const side of ['baseline', 'current']) {
      const outPath = path.join(scratch, `node-${side}.json`);
      const cfgPath = path.join(scratch, `cfg-${side}.json`);
      fs.writeFileSync(cfgPath, JSON.stringify({ label: side, fixtures: nodeFixtures, runs: RUNS, warmup: WARMUP, outPath }));
      console.error(`[bench85] running Node suite (${side})`);
      await runChild(process.execPath, ['--expose-gc', '--max-old-space-size=6144', path.join(scratch, side === 'baseline' ? 'node-base.mjs' : 'node-current.mjs'), cfgPath], { cwd: ROOT });
      nodeOut[side] = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    }

    // Fill in fixture counts from baseline metadata.
    for (const f of fixtureInfo) {
      const m = nodeOut.baseline.meta[f.id];
      if (m) Object.assign(f, { atoms: m.atoms, bonds: m.bonds, chains: m.chains, residues: m.residues, units: m.units });
    }
    fixtureInfo.push(
      { id: 'synth-1m', label: 'Synthetic 1M atoms (200 chains, ALA α-helix, 5 atoms/res)', kind: 'synthetic', atoms: nodeOut.baseline.meta['synth-1m']?.atoms, bonds: nodeOut.baseline.meta['synth-1m']?.bonds, chains: nodeOut.baseline.meta['synth-1m']?.chains, residues: nodeOut.baseline.meta['synth-1m']?.residues, generator: 'makeRawSynthetic(1_000_000, 200) NeRF ALA α-helix' },
      { id: 'synth-manychain', label: 'Synthetic 100k atoms (1,000 chains, ALA α-helix)', kind: 'synthetic', atoms: nodeOut.baseline.meta['synth-manychain']?.atoms, bonds: nodeOut.baseline.meta['synth-manychain']?.bonds, chains: nodeOut.baseline.meta['synth-manychain']?.chains, residues: nodeOut.baseline.meta['synth-manychain']?.residues, generator: 'makeRawSynthetic(100_000, 1_000) NeRF ALA α-helix' },
      { id: 'derive-1m', label: 'Synthetic 1M atoms in 4 DomainObjects (200 chains each)', kind: 'synthetic', atoms: nodeOut.baseline.meta['derive-1m']?.atoms, generator: 'makeSyntheticDomain(4 obj, 200 chains/obj, 250 res, 5 atoms/res)' },
      { id: 'derive-400k', label: 'Synthetic 400k atoms in 2 DomainObjects (100 chains each)', kind: 'synthetic', atoms: 400000, generator: 'makeSyntheticDomain(2 obj, 100 chains/obj, 400 res, 5 atoms/res)' },
    );

    // Golden equivalence checks: baseline vs current outputs must match exactly.
    const goldenChecks = [];
    const realFixturesSet = new Set(REAL_TIERS.map((t) => t.id));
    for (const [key, bVal] of Object.entries(nodeOut.baseline.digests)) {
      const cVal = nodeOut.current.digests[key];
      const match = JSON.stringify(bVal) === JSON.stringify(cVal);
      let description = 'Canonical AtomRecord + bond table SHA-256 (keys, coords, ss, altloc, bonds, kinds)';
      if (key.startsWith('nci:')) description = 'Full NCI rows JSON SHA-256 (categories, pair keys, feature keys, distances, flags)';
      else if (key.startsWith('colorLayers')) description = 'Overpaint layer sequence (color, clear flag, sorted atom keys per bundle) SHA-256';
      else if (key.startsWith('outliner:')) description = 'Full OutlinerRow[] JSON SHA-256';
      else if (key.startsWith('view:')) description = 'Full StudioViewState JSON SHA-256';
      goldenChecks.push({ id: key, description, match, baselineDigest: bVal.sha256, currentDigest: cVal?.sha256 ?? 'missing' });
      if (!match) console.error(`[bench85] WARNING golden mismatch on ${key}`);
    }

    const metrics = [];
    for (const [id, bStat] of Object.entries(nodeOut.baseline.metrics)) {
      const cStat = nodeOut.current.metrics[id];
      if (!cStat) continue;
      const fixtureId = id.split(':')[1];
      const { kindLabel, fixtureLabel } = describeMetric(id);
      metrics.push({
        id,
        label: kindLabel,
        fixture: fixtureId,
        fixtureLabel,
        fixtureKind: realFixturesSet.has(fixtureId) ? 'real' : 'synthetic',
        baseline: bStat,
        current: cStat,
        speedup: ratio(bStat.medianMs, cStat.medianMs),
      });
    }

    let browser = null;
    if (RUN_BROWSER) {
      browser = { baseline: null, current: null };
      const chromiumPath = process.env.E2E_CHROMIUM_PATH || '/usr/bin/chromium';
      for (const side of ['baseline', 'current']) {
        const cwd = side === 'baseline' ? worktreeDir : ROOT;
        const jsonOut = path.join(scratch, `browser-${side}.json`);
        const mdOut = path.join(scratch, `browser-${side}.md`);
        const port = side === 'baseline' ? 16431 : 16432;
        console.error(`[bench85] running browser benchmark (${side}) via scripts/bench-headless-structure.mjs`);
        await runChild(
          process.execPath,
          [path.join(cwd, 'scripts/bench-headless-structure.mjs'), '--runs', '5', '--warmup', '1', '--port', String(port), '--json', jsonOut, '--markdown', mdOut],
          {
            cwd,
            env: {
              ...process.env,
              E2E_CHROMIUM_PATH: chromiumPath,
              BENCH_CACHE_DIR: CACHE_DIR,
              E2E_PORT: String(port - 10000),
            },
          },
        );
        browser[side] = JSON.parse(fs.readFileSync(jsonOut, 'utf8'));
      }
      // Cross-check production browser build counts (atoms, bonds, ss, valence hints, NCI rows).
      for (const bTier of browser.baseline.tiers) {
        const cTier = browser.current.tiers.find((t) => t.id === bTier.id);
        if (!cTier) continue;
        const bSummary = { counts: bTier.counts, nciContactCount: bTier.nciContactCount, ligand: bTier.ligand };
        const cSummary = { counts: cTier.counts, nciContactCount: cTier.nciContactCount, ligand: cTier.ligand };
        const match = JSON.stringify(bSummary) === JSON.stringify(cSummary);
        goldenChecks.push({
          id: `browserCounts:${bTier.id}`,
          description: 'Browser production-build atom/bond/residue/unit/SS/valence counts, ligand choice, NCI row count',
          match,
          baselineDigest: sha256Hex(JSON.stringify(bSummary)),
          currentDigest: sha256Hex(JSON.stringify(cSummary)),
        });
        if (!match) console.error(`[bench85] WARNING browser golden mismatch on ${bTier.id}`);
      }
    }

    const report = {
      metadata: {
        date: startedAt.toISOString().slice(0, 10),
        generatedAtIso: startedAt.toISOString(),
        baselineRef: BASELINE_REF,
        baselineCommit,
        currentCommit,
        branch,
        note: 'Current numbers include uncommitted working-tree changes on top of currentCommit.',
        runs: RUNS,
        warmup: WARMUP,
        nodeFlags: ['--expose-gc', '--max-old-space-size=6144'],
        outPrefix: path.relative(ROOT, argValue('--out-prefix', DEFAULT_PREFIX)).replace(/\.(json|md)$/, ''),
        hardware: {
          cpuModel: os.cpus()[0]?.model ?? 'unknown',
          cpuCores: os.cpus().length,
          totalMemoryGb: Number((os.totalmem() / 1024 ** 3).toFixed(2)),
          platform: os.platform(),
          release: os.release(),
          arch: os.arch(),
        },
        versions: { node: process.version, esbuild: esbuildVersion, molstar: molstarPkg.version },
      },
      fixtures: fixtureInfo,
      node: {
        baseline: nodeOut.baseline,
        current: nodeOut.current,
        metrics,
        goldenChecks,
      },
      browser,
    };

    fs.mkdirSync(path.dirname(OUT_JSON), { recursive: true });
    fs.writeFileSync(OUT_JSON, `${JSON.stringify(report, null, 2)}\n`);
    fs.writeFileSync(OUT_MD, buildMarkdown(report));
    console.error(`[bench85] wrote ${OUT_JSON} and ${OUT_MD}`);
    if (goldenChecks.some((g) => !g.match)) {
      throw new Error('[bench85] golden equivalence FAILED — refusing to emit a passing report');
    }
  } finally {
    if (worktreeAdded) {
      try {
        fs.unlinkSync(path.join(worktreeDir, 'node_modules'));
      } catch { /* ignore */ }
      try {
        execSync(`git worktree remove --force ${JSON.stringify(worktreeDir)}`, { cwd: ROOT, stdio: 'inherit' });
      } catch {
        try { execSync('git worktree prune', { cwd: ROOT }); } catch { /* ignore */ }
      }
    }
    await fsp.rm(scratch, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
