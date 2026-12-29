import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

function readSrc(relPath: string): string {
  return readFileSync(new URL(`../../${relPath}`, import.meta.url), 'utf8');
}

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '');
}

interface ImportEntry {
  specifier: string;
  isTypeOnly: boolean;
}

function listImports(src: string): ImportEntry[] {
  const clean = stripComments(src);
  const out: ImportEntry[] = [];
  const re = /^import\s+(type\s+)?[\s\S]*?from\s+['"]([^'"]+)['"]/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(clean))) out.push({ specifier: m[2]!, isTypeOnly: Boolean(m[1]) });
  const bare = /^import\s+['"]([^'"]+)['"]/gm;
  while ((m = bare.exec(clean))) out.push({ specifier: m[1]!, isTypeOnly: false });
  return out;
}

const RENDERER = 'engine/surfaceRenderer.ts';
const SERVICES = [
  'graphics/surface/surfaceService.ts',
  'graphics/graphicsService.ts',
  'graphics/clipping/clippingController.ts',
];
const PURE_DOMAIN = [
  'domain/surface/plan.ts',
  'domain/clippingFit.ts',
  'domain/surfaceColoring.ts',
];

describe('surface / graphics architecture boundaries (issue #72 AC2)', () => {
  it('SurfaceRenderer never touches IndexedDB, grid persistence, solver clients, or network fetch', () => {
    const raw = readSrc(RENDERER);
    const src = stripComments(raw);
    const imports = listImports(raw).map((i) => i.specifier);

    for (const spec of imports) {
      expect(spec).not.toMatch(/persistence|surfaceGrids|surfaceGridStatus|fieldRepository/);
      expect(spec).not.toMatch(/mlpFieldClient|apbs|solver|client$/i);
      expect(spec).not.toMatch(/^(react|react-dom|zustand)(\/|$)/);
      expect(spec).not.toMatch(/stores\//);
    }
    expect(src).not.toMatch(/\bindexedDB\b|\bfetch\s*\(|\bopenDb\b/);
    expect(src).not.toMatch(/\b(load|save|delete)(Es|Mlp)GridFromCache\b/);
    // Renderer still owns Mol* node materialization.
    expect(imports.some((s) => s.startsWith('molstar/'))).toBe(true);
  });

  it('SurfaceRenderer does not import solver or storage helpers indirectly via domain barrels', () => {
    const imports = listImports(readSrc(RENDERER)).map((i) => i.specifier);
    // All non-Mol* value/type imports stay in domain, graphics themes, or local plan types.
    for (const spec of imports) {
      if (spec.startsWith('molstar/')) continue;
      expect(spec.startsWith('.')).toBe(true);
      expect(spec).not.toMatch(/persistence|stores|engine\/|mlpFieldClient/);
    }
  });

  it('SurfaceService, GraphicsService, and ClippingController have no React, Zustand, or Mol* dependencies', () => {
    for (const rel of SERVICES) {
      const raw = readSrc(rel);
      const imports = listImports(raw);
      for (const entry of imports) {
        expect(entry.specifier, `${rel} -> ${entry.specifier}`).not.toMatch(
          /^(react|react-dom|zustand)(\/|$)|molstar/,
        );
        if (!entry.isTypeOnly) {
          expect(entry.specifier, `runtime import in ${rel}`).not.toMatch(/stores\//);
          expect(entry.specifier).not.toContain('molstarAdapter');
        }
      }
      // Domain mutations flow through injected runDomainMutation rather than direct store setters.
      expect(stripComments(raw)).not.toMatch(/useStudio\.getState|studioStore/);
    }
  });

  it('pure domain surface/clipping helpers stay framework-, Mol*-, and IO-free', () => {
    for (const rel of PURE_DOMAIN) {
      const imports = listImports(readSrc(rel)).map((i) => i.specifier);
      for (const spec of imports) {
        expect(spec, `${rel} -> ${spec}`).not.toMatch(
          /react|zustand|molstar|engine\/|persistence\/|stores\/|graphics\/|node:/,
        );
      }
    }
  });

  it('StudioSession facade composes the extracted services while implementing StudioApi', () => {
    const sessionSrc = stripComments(readSrc('stores/session.ts'));
    expect(sessionSrc).toContain('class StudioSession implements StudioApi');
    expect(sessionSrc).toContain('new SurfaceService(');
    expect(sessionSrc).toContain('new GraphicsService(');
    expect(sessionSrc).toContain('new ClippingController(');
    // Project IO methods remain on the session facade (untouched by this refactor).
    for (const name of ['openProjectFile', 'openProjectText', 'saveProject', 'serializeCurrentProjectJson']) {
      expect(sessionSrc).toContain(`${name}(`);
    }
  });

  it('MolstarAdapter delegates surface coloring node maintenance to SurfaceRenderer', () => {
    const adapterSrc = stripComments(readSrc('engine/molstarAdapter.ts'));
    expect(adapterSrc).toContain('new SurfaceRenderer(');
    expect(adapterSrc).toContain('this.surfaceRenderer.syncSurfaceColoring(');
    expect(adapterSrc).toContain('this.surfaceRenderer.dispose()');
  });
});
