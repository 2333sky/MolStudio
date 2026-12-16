/**
 * Viewport background rules for the light-only theme.
 *
 * MolStudio ships a single light theme, so `dark` is only accepted as a legacy
 * value (old project files, scripts and capture options) and normalizes to
 * `white`. Custom `#rgb` / `#rrggbb` backgrounds remain valid scientific
 * figure parameters.
 */
export const DEFAULT_BACKGROUND = 'white';

export function normalizeBackgroundSetting(raw: unknown): string {
  if (typeof raw !== 'string') return DEFAULT_BACKGROUND;
  const value = raw.trim().toLowerCase();
  if (value === 'dark' || value === 'white') return DEFAULT_BACKGROUND;
  if (/^#[0-9a-f]{3}$/.test(value) || /^#[0-9a-f]{6}$/.test(value)) return value;
  return DEFAULT_BACKGROUND;
}
