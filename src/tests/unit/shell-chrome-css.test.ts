import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

function readSource(relPath: string): string {
  return readFileSync(fileURLToPath(new URL(`../../../${relPath}`, import.meta.url)), 'utf8');
}

function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

const OWNED_CSS = [
  'src/app/App.css',
  'src/components/common/common.css',
  'src/components/common/colorCascade.css',
  'src/components/header/Header.css',
  'src/components/command/CommandBar.css',
  'src/components/palette/CommandPalette.css',
] as const;

describe('shell chrome CSS token and surface discipline', () => {
  it('uses no backdrop-filter glass and no decorative chrome gradients', () => {
    for (const file of OWNED_CSS) {
      const css = stripComments(readSource(file));
      expect(css.includes('backdrop-filter')).toBe(false);
      const withoutMixedRing = css.replace(/\.ms-cmenu__mixed-ring\s*\{[^}]*\}/g, '');
      expect(withoutMixedRing.includes('gradient(')).toBe(false);
    }
  });

  it('never redefines global .ms-sr-only and relies on global focus-visible ring', () => {
    for (const file of OWNED_CSS) {
      const css = stripComments(readSource(file));
      expect(/\.ms-sr-only\s*\{/.test(css)).toBe(false);
    }
    const baseCss = readSource('src/styles/base.css');
    expect(/\.ms-sr-only\s*\{/.test(baseCss)).toBe(true);
    expect(/:focus-visible/.test(baseCss)).toBe(true);
  });

  it('uses font-size tokens everywhere and radius tokens for rectangular corners', () => {
    for (const file of OWNED_CSS) {
      const css = stripComments(readSource(file));
      const fontSizes = css.match(/font-size\s*:\s*[^;]+;/g) ?? [];
      expect(fontSizes.length).toBeGreaterThan(0);
      for (const decl of fontSizes) {
        expect(decl).toMatch(/font-size\s*:\s*var\(--ms-fs-[a-z0-9-]+\);/);
      }

      const radii = css.match(/border-radius\s*:\s*[^;]+;/g) ?? [];
      expect(radii.length).toBeGreaterThan(0);
      for (const decl of radii) {
        const value = decl.replace(/border-radius\s*:\s*/, '').replace(/;$/, '').trim();
        for (const part of value.split(/\s+/)) {
          const ok =
            part === '0' || part === '50%' || /^var\(--ms-radius-[a-z0-9-]+\)$/.test(part);
          expect(ok, `${file} has non-token radius: ${decl}`).toBe(true);
        }
      }
    }
  });

  it('keeps .ms-icon-btn minimum touch box at >= 40x40 despite 28px control token', () => {
    const commonCss = stripComments(readSource('src/components/common/common.css'));
    const match = commonCss.match(/^\.ms-icon-btn\s*\{([^}]*)\}/m);
    expect(match).not.toBeNull();
    const body = match![1];
    expect(/min-width\s*:\s*40px\s*;/.test(body)).toBe(true);
    expect(/min-height\s*:\s*40px\s*;/.test(body)).toBe(true);
    expect(/width\s*:\s*var\(--ms-control-h\)\s*;/.test(body)).toBe(true);
    expect(/height\s*:\s*var\(--ms-control-h\)\s*;/.test(body)).toBe(true);

    const tokensCss = readSource('src/styles/tokens.css');
    expect(/--ms-control-h\s*:\s*28px\s*;/.test(tokensCss)).toBe(true);
  });

  it('uses the single accent token and hairline borders on owned overlay chrome', () => {
    const paletteCss = stripComments(readSource('src/components/palette/CommandPalette.css'));
    expect(paletteCss).toContain('var(--ms-accent)');
    expect(paletteCss).toContain('var(--ms-border-1)');

    const cmdCss = stripComments(readSource('src/components/command/CommandBar.css'));
    expect(cmdCss).toContain('var(--ms-accent)');
    expect(cmdCss).not.toMatch(/text-transform\s*:\s*uppercase/);
  });
});
