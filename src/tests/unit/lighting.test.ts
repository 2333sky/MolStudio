import { describe, expect, it } from 'vitest';
import { DEFAULT_BACKGROUND, normalizeBackgroundSetting } from '@/domain/lighting';
import { buildDomainFromProject, parseProjectJson, serializeProject } from '@/persistence/project';

function legacyProject(lighting?: unknown): string {
  return JSON.stringify({
    format: 'molstudio-project',
    schemaVersion: 1,
    projectName: 'legacy',
    ...(lighting !== undefined ? { lighting } : {}),
    objects: [],
    selections: [],
    measurements: [],
    results: [],
    overlays: [],
  });
}

describe('light theme background normalization', () => {
  it('normalizes legacy, missing and unknown values to white', () => {
    expect(DEFAULT_BACKGROUND).toBe('white');
    expect(normalizeBackgroundSetting('dark')).toBe('white');
    expect(normalizeBackgroundSetting('DARK')).toBe('white');
    expect(normalizeBackgroundSetting(undefined)).toBe('white');
    expect(normalizeBackgroundSetting(null)).toBe('white');
    expect(normalizeBackgroundSetting('')).toBe('white');
    expect(normalizeBackgroundSetting('white')).toBe('white');
    expect(normalizeBackgroundSetting('transparent')).toBe('white');
    expect(normalizeBackgroundSetting('not-a-colour')).toBe('white');
    expect(normalizeBackgroundSetting('#ABC')).toBe('#abc');
    expect(normalizeBackgroundSetting(' #E2E8F0 ')).toBe('#e2e8f0');
  });

  it('migrates legacy dark and missing project lighting to white without bumping the schema', () => {
    for (const lighting of [{ preset: 'classic', background: 'dark' }, undefined] as const) {
      const file = parseProjectJson(legacyProject(lighting));
      expect(file.schemaVersion).toBe(1);
      expect(file.lighting).toEqual({ preset: 'classic', background: 'white' });
      const built = buildDomainFromProject(file, []);
      expect(built.state.lighting).toEqual({ preset: 'classic', background: 'white' });
    }
  });

  it('preserves custom hex backgrounds and re-serializes legacy dark as white', () => {
    const custom = parseProjectJson(legacyProject({ preset: 'flat', background: '#E2E8F0' }));
    expect(custom.lighting).toEqual({ preset: 'flat', background: '#e2e8f0' });
    const built = buildDomainFromProject(custom, []);
    expect(built.state.lighting.background).toBe('#e2e8f0');

    built.state.lighting.background = 'dark';
    const serialized = serializeProject(built.state, { profile: custom.profile });
    expect(serialized.schemaVersion).toBe(1);
    expect(serialized.lighting).toEqual({ preset: 'flat', background: 'white' });
  });
});
