/**
 * Pure formatting and geometry helpers for the TMol workbench UI.
 *
 * Nothing here talks to a provider or invents values: a missing or non-finite
 * number formats as an em dash, and missing provenance fields produce no row.
 */
import type { TmolCapabilityState } from '@/tmol/store';
import type { TmolCapabilities, TmolInspectReport, TmolJobResult } from '@/tmol/types';

/** Fixed-precision REU (or any numeric metric) with an em dash for missing values. */
export function formatFixed(value: number | null | undefined, digits = 2): string {
  return value === null || value === undefined || !Number.isFinite(value)
    ? '—'
    : value.toFixed(digits);
}

/** Explicit `+` on positive values so signed deltas read as a column. */
export function formatSigned(value: number | null | undefined, digits = 2): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return value > 0 ? `+${value.toFixed(digits)}` : value.toFixed(digits);
}

/** Leading characters of a hex digest for compact display. */
export function shortHash(value: string | null | undefined, length = 12): string {
  if (!value) return '—';
  return value.length > length ? `${value.slice(0, length)}…` : value;
}

/** Compact `host:port` (or host/path prefix) for a backend URL. */
export function backendHost(url: string): string {
  const text = url.trim();
  if (!text) return '';
  const fallback = text.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/\/+$/, '');
  try {
    const parsed = new URL(text);
    return parsed.host || fallback;
  } catch {
    return fallback;
  }
}

/** Safe non-zero symmetric range for bar scaling. */
export function safeRange(range: number | null | undefined): number {
  return range !== null && range !== undefined && Number.isFinite(range) && range > 0 ? range : 1;
}

export interface BarGeometry {
  y: number;
  height: number;
}

/**
 * Vertical position and height of one diverging bar above/below `centerY`.
 * Values outside the scale clamp to the half-height; tiny non-zero and zero
 * values keep a 1-unit hairline so every residue stays hoverable.
 */
export function divergingBar(
  value: number,
  range: number,
  centerY: number,
  halfHeight: number,
): BarGeometry {
  const magnitude = Number.isFinite(value) ? Math.min(1, Math.abs(value) / safeRange(range)) : 0;
  const height = Math.min(halfHeight, Math.max(1, magnitude * halfHeight));
  if (value < 0) return { y: centerY, height };
  if (value > 0) return { y: centerY - height, height };
  return { y: centerY - height / 2, height };
}

/** Horizontal slot width and drawn bar width for `count` bars across `width`. */
export function barSlot(count: number, width: number): { slot: number; width: number } {
  if (count <= 0) return { slot: width, width: 0 };
  const slot = width / count;
  const barWidth = slot >= 5 ? Math.min(18, slot * 0.76) : slot * 0.84;
  return { slot, width: barWidth };
}

/** SVG polyline points for a convergence trace, clamped inside the box. */
export function convergencePoints(
  points: readonly (readonly [number, number])[],
  maxAbs: number,
  width = 100,
  centerY = 30,
  halfHeight = 28,
): string {
  if (points.length === 0) return '';
  const lastStep = points[points.length - 1]?.[0] ?? 0;
  const scale = safeRange(maxAbs);
  return points
    .map(([step, best]) => {
      const x = lastStep > 0 ? Math.min(width, Math.max(0, (step / lastStep) * width)) : 0;
      const rawY = centerY - (best / scale) * halfHeight;
      const y = Math.min(centerY + halfHeight, Math.max(centerY - halfHeight, rawY));
      return `${x.toFixed(2)},${y.toFixed(2)}`;
    })
    .join(' ');
}

export interface ProvenanceEntry {
  id: string;
  label: string;
  value: string;
  /** Full value copied to the clipboard; defaults to `value`. */
  copyValue?: string;
  mono?: boolean;
}

/**
 * Only the fields actually present on the result object. Hashes display a
 * prefix but copy the complete digest.
 */
export function provenanceEntries(
  result: TmolJobResult,
  jobId?: string | null,
): ProvenanceEntry[] {
  const entries: ProvenanceEntry[] = [];
  if (result.scoreFunction) {
    entries.push({ id: 'scoreFunction', label: 'Score function', value: result.scoreFunction, mono: true });
  }
  if (result.seed !== null && result.seed !== undefined) {
    entries.push({ id: 'seed', label: 'Seed', value: String(result.seed), mono: true });
  }
  if (result.device) {
    entries.push({ id: 'device', label: 'Device', value: result.device, mono: true });
  }
  if (result.tmolVersion) {
    entries.push({ id: 'tmolVersion', label: 'TMol version', value: result.tmolVersion, mono: true });
  }
  if (result.torchVersion) {
    entries.push({ id: 'torchVersion', label: 'PyTorch', value: result.torchVersion, mono: true });
  }
  if (result.identity?.authority) {
    entries.push({
      id: 'authority',
      label: 'Identity authority',
      value: result.identity.verified
        ? `${result.identity.authority} (verified)`
        : result.identity.authority,
      mono: true,
    });
  }
  if (result.inputFormat) {
    entries.push({ id: 'inputFormat', label: 'Input format', value: result.inputFormat.toUpperCase(), mono: true });
  }
  if (jobId) {
    entries.push({
      id: 'jobId',
      label: 'Job ID',
      value: jobId.length > 20 ? shortHash(jobId, 12) : jobId,
      copyValue: jobId,
      mono: true,
    });
  }
  if (result.inputSha256) {
    entries.push({
      id: 'inputSha256',
      label: 'Input SHA-256',
      value: shortHash(result.inputSha256, 12),
      copyValue: result.inputSha256,
      mono: true,
    });
  }
  return entries;
}

export type PreflightState = 'pass' | 'warning' | 'blocker' | 'pending';

export interface PreflightCheck {
  id: string;
  state: PreflightState;
  label: string;
  detail?: string;
}

export interface PreflightInput {
  configured: boolean;
  capabilityState: TmolCapabilityState;
  capabilities: Pick<TmolCapabilities, 'operations' | 'maxAtoms'> | null;
  object: {
    id: string;
    name: string;
    atomCount: number;
    residueCount?: number;
    hasLigand?: boolean;
  } | null;
  inspect: TmolInspectReport | null;
  inspectObjectId: string | null;
}

/**
 * Readiness checks derived only from live store data. Blocker strings for a
 * failed inspection are rendered once by the panel's alert box, not repeated
 * in `detail`.
 */
export function preflightChecks(input: PreflightInput): PreflightCheck[] {
  const checks: PreflightCheck[] = [];
  if (!input.configured) {
    checks.push({
      id: 'backend',
      state: 'blocker',
      label: 'Provider not configured',
      detail: 'Enter a provider URL and save to enable jobs.',
    });
  } else if (input.capabilityState === 'checking') {
    checks.push({ id: 'backend', state: 'pending', label: 'Reading provider capabilities…' });
  } else if (input.capabilityState === 'error') {
    checks.push({
      id: 'backend',
      state: 'blocker',
      label: 'Provider connection failed',
      detail: 'Use Check to retry once the service is running.',
    });
  } else if (input.capabilities) {
    checks.push({
      id: 'backend',
      state: 'pass',
      label: 'Provider capabilities verified',
      detail: `${input.capabilities.operations.length} operation${input.capabilities.operations.length === 1 ? '' : 's'} advertised`,
    });
  } else {
    checks.push({
      id: 'backend',
      state: 'pending',
      label: 'Provider capabilities unchecked',
      detail: 'Use Check to read operations and limits.',
    });
  }

  const { object } = input;
  if (!object) {
    checks.push({
      id: 'structure',
      state: 'blocker',
      label: 'No structure loaded',
      detail: 'Open a structure file before running TMol.',
    });
    return checks;
  }

  checks.push({
    id: 'structure',
    state: 'pass',
    label: 'Structure selected',
    detail:
      `${object.atomCount} atoms` +
      (object.residueCount !== undefined ? ` · ${object.residueCount} residues` : ''),
  });

  if (object.hasLigand === true) {
    checks.push({
      id: 'components',
      state: 'warning',
      label: 'Non-protein components present',
      detail: 'Protein-only scoring: ligands, ions and waters are outside TMol energy terms.',
    });
  }

  if (input.capabilities?.maxAtoms != null && object.atomCount > input.capabilities.maxAtoms) {
    checks.push({
      id: 'budget',
      state: 'warning',
      label: 'Above advertised atom budget',
      detail: `${object.atomCount} atoms exceeds ${input.capabilities.maxAtoms} limit.`,
    });
  }

  const report = object && input.inspectObjectId === object.id ? input.inspect : null;
  if (!report) {
    checks.push({
      id: 'inspect',
      state: 'pending',
      label: 'Backend preflight not run',
      detail: 'Run Inspect to verify residues, chains and numbering.',
    });
  } else if (report.atomCount !== object.atomCount) {
    checks.push({
      id: 'inspect',
      state: 'pending',
      label: 'Structure changed since preflight',
      detail: `Preflight covered ${report.atomCount} atoms; current structure has ${object.atomCount}. Re-run Inspect.`,
    });
  } else if (report.ok) {
    checks.push({
      id: 'inspect',
      state: 'pass',
      label: 'Backend preflight passed',
      detail:
        `${report.atomCount} atoms · ${report.residueCount} residues` +
        (report.chains.length > 0 ? ` · ${report.chains.length} chain${report.chains.length === 1 ? '' : 's'}` : '') +
        (report.identity ? ` · ${report.identity} numbering` : ''),
    });
  } else {
    checks.push({
      id: 'inspect',
      state: 'blocker',
      label: 'Backend preflight blocked',
    });
  }

  return checks;
}

/**
 * Clipboard write with a DOM fallback; resolves true only when a copy path
 * succeeded. Never throws and never opens a browser dialog.
 */
export async function copyToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to the textarea fallback below.
    }
  }
  if (typeof document === 'undefined') return false;
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  } catch {
    return false;
  }
}
