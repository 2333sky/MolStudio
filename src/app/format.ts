export function formatClock(timestamp: number): string {
  if (!timestamp || !Number.isFinite(timestamp)) return '--:--:--';
  const date = new Date(timestamp);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export function formatPercent(value: number | undefined): string | null {
  if (value == null || !Number.isFinite(value)) return null;
  return `${Math.round(Math.max(0, Math.min(1, value)) * 100)}%`;
}

export function classNames(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(' ');
}

export const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

export function normalizeBackground(value: string): string {
  const trimmed = value.trim();
  const lower = trimmed.toLowerCase();
  // Light theme only: legacy 'dark' values are treated as white.
  if (lower === 'dark') return 'white';
  if (lower === 'white' || lower === 'transparent') return lower;
  return trimmed;
}

export function ensurePngExtension(name: string): string {
  const trimmed = name.trim() || 'molstudio-capture';
  return /\.png$/i.test(trimmed) ? trimmed : `${trimmed}.png`;
}
