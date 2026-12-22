/**
 * Where the TMol backend lives.
 *
 * The URL is a local preference: MolStudio is browser-only, so the tool can
 * only talk to a MolBridge service the user points it at. Nothing is probed
 * until a URL exists, and an empty URL means "not configured" everywhere.
 */

import { embedded } from '../app/extensionHost';

const STORAGE_KEY = 'molstudio.tmol.backendUrl';

/** Build-time default (`VITE_TMOL_BACKEND_URL`), used when nothing is stored. */
function envDefault(): string {
  const env = (import.meta as { env?: Record<string, string | undefined> }).env;
  const value = env?.VITE_TMOL_BACKEND_URL;
  return typeof value === 'string' ? value : '';
}

/** Returns a normalized http(s) base URL, or `null` when the input is unusable. */
export function normalizeBackendUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  const path = url.pathname.replace(/\/+$/, '');
  return `${url.origin}${path}`;
}

export function readStoredBackendUrl(): string {
  if (embedded) return '';
  const fallback = normalizeBackendUrl(envDefault()) ?? '';
  if (typeof localStorage === 'undefined') return fallback;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw === null) return fallback;
    return normalizeBackendUrl(raw) ?? '';
  } catch {
    return fallback;
  }
}

/** Persists a URL; `null` or an unusable value clears the preference. */
export function writeStoredBackendUrl(url: string | null): string {
  const normalized = url === null ? null : normalizeBackendUrl(url);
  if (!embedded && typeof localStorage !== 'undefined') {
    try {
      if (normalized) localStorage.setItem(STORAGE_KEY, normalized);
      else localStorage.removeItem(STORAGE_KEY);
    } catch {
      /* storage unavailable: the preference stays in memory for this session */
    }
  }
  return normalized ?? '';
}

export const TMOL_BACKEND_STORAGE_KEY = STORAGE_KEY;
