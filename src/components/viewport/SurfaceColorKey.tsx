import type React from 'react';
/**
 * Single viewport surface color key for domain-owned `surfaceColoring`.
 *
 * Rendered inside the viewport tree (no portal), pointer-transparent, and only
 * present while a surface coloring is active and `showLegend !== false`.
 * Replaces separate ES/hydrophobicity floating legend implementations so only
 * one color key can ever appear at a time.
 */
import { backgroundToHex } from '@/domain/graphicsSettings';
import {
  INTERPRETATION_TEXT,
  KYTE_DOOLITTLE_SCALE,
  UNMAPPED_HYDROPHOBICITY_COLOR,
  UNMAPPED_LEGEND_LABEL,
  UNMAPPED_LEGEND_NOTE,
  getHydrophobicityPalette,
  hydrophobicityColorbarCss,
  type HydrophobicityPaletteId,
} from '@/domain/hydrophobicityScales';
import { HYDROPHOBICITY_SCALES } from '@/domain/hydrophobicityScales';
import { getMlpGrid, isMlpFieldConsistentWithKey } from '@/domain/mlpField';
import {
  getElectrostaticsThemeCoverage,
  type ElectrostaticsThemeCoverage,
} from '@/graphics/electrostatics/theme';
import {
  electrostaticGridStore,
  isEsGridValidForSurfaceColoring,
} from '@/graphics/electrostatics/sampling';
import {
  formatRangeLabel,
  legendTickLabels,
  paletteCssGradient,
  palettePolarityText,
  type PaletteId,
} from '@/graphics/electrostatics/palette';
import { useElectrostaticsStore } from '@/graphics/electrostatics/store';
import { useSurfaceGridStatusStore } from '@/persistence/surfaceGridStatus';
import { useStudio } from '@/stores/studioStore';
import {
  isSurfaceLayerRevisionCurrent,
  normalizeSurfaceColoring,
  orderedSurfaceLayers,
  type ElectrostaticsSurfaceLayer,
  type HydrophobicitySurfaceLayer,
  type SurfaceLayerState,
} from '@/domain/surfaceColoring';
import type { SurfaceGridCacheState } from '@/persistence/surfaceGridStatus';
import './SurfaceColorKey.css';

function hexLuminance(hex: string): number {
  const n = Number.parseInt(hex.slice(1), 16);
  const r = (n >> 16) & 0xff;
  const g = (n >> 8) & 0xff;
  const b = n & 0xff;
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
}

export function formatHydrophobLegendTick(value: number): string {
  if (!Number.isFinite(value) || value === 0) return '0';
  const fixed = value.toFixed(1);
  return value > 0 ? `+${fixed}` : fixed;
}

function formatVec3Text(value: unknown): string | null {
  if (!Array.isArray(value) || value.length !== 3) return null;
  const nums = value.map(Number);
  if (!nums.every((n) => Number.isFinite(n))) return null;
  return nums.join(', ');
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

type GridCacheStateValue = ReturnType<typeof useSurfaceGridStatusStore.getState>['byKey'][string]['state'];

function combinedBadge(layer: SurfaceLayerState) {
  return layer.mode === 'combined' ? (
    <span data-testid="surface-combined-badge" className="ms-surface-color-key__badge">
      Combined
    </span>
  ) : null;
}

function staleBadge(stale: boolean) {
  return stale ? (
    <span data-testid="surface-stale-badge" className="ms-surface-color-key__badge">
      Stale
    </span>
  ) : null;
}

function esCard(
  layer: ElectrostaticsSurfaceLayer,
  themeClass: string,
  esApplied: ReturnType<typeof useElectrostaticsStore.getState>['applied'],
  esThemeAttached: boolean,
  gridCacheState: GridCacheStateValue | undefined,
  stale: boolean,
) {
  if (layer.showLegend === false) return null;
  const sampler = electrostaticGridStore.peek(layer.fieldKey);
  const grid = sampler?.grid ?? null;
  if (!grid) return null;
  // Validate grid fingerprint/domain without forcing single-object targetFingerprint for combined grids.
  const valid = layer.mode === 'combined'
    ? isEsGridValidForSurfaceColoring(grid, layer, undefined)
    : isEsGridValidForSurfaceColoring(grid, layer, layer.targetFingerprint || undefined);
  if (!valid || gridCacheState === 'restoring' || gridCacheState === 'missing') return null;
  const domain = layer.domain;
  const rangeR =
    domain[1] > 0 && domain[0] < 0
      ? Math.min(Math.abs(domain[0]), Math.abs(domain[1]))
      : Math.max(Math.abs(domain[0]), Math.abs(domain[1]));
  const effectiveR = Number.isFinite(rangeR) && rangeR > 0 ? rangeR : 10;
  const ticks = legendTickLabels(effectiveR);
  const paletteId: PaletteId =
    layer.paletteId === 'blue-white-red' ? 'blue-white-red' : 'red-white-blue';
  const appliedMatches = esApplied && esApplied.fieldKey === layer.fieldKey ? esApplied : null;
  const solverParams = {
    ...asRecord(appliedMatches?.requestedSolver),
    ...asRecord(grid?.solver?.parameters),
  };
  const prepParams = {
    ...asRecord(appliedMatches?.requestedPrep),
    ...asRecord(grid?.prepParams),
  };
  const temperature = Number(solverParams.temperature);
  const pdie = Number(solverParams.pdie);
  const sdie = Number(solverParams.sdie);
  const method = typeof solverParams.method === 'string' ? solverParams.method : 'mg-auto';
  const dimeText = formatVec3Text(solverParams.dime);
  const fglenText = formatVec3Text(solverParams.fglen);
  const cglenText = formatVec3Text(solverParams.cglen);
  const forcefield = typeof prepParams.forcefield === 'string' ? prepParams.forcefield : null;
  const ph = prepParams.ph !== undefined ? String(prepParams.ph) : null;

  const paramParts: string[] = [];
  paramParts.push(`method: ${method}`);
  if (dimeText) paramParts.push(`dime: ${dimeText}`);
  if (fglenText) paramParts.push(`fglen: ${fglenText}`);
  if (cglenText) paramParts.push(`cglen: ${cglenText}`);
  if (Number.isFinite(pdie)) paramParts.push(`pdie: ${formatRangeLabel(pdie)}`);
  if (Number.isFinite(sdie)) paramParts.push(`sdie: ${formatRangeLabel(sdie)}`);
  if (Number.isFinite(temperature)) paramParts.push(`temperature: ${temperature} K`);
  if (forcefield) paramParts.push(`forcefield: ${forcefield}`);
  if (ph) paramParts.push(`pH: ${ph}`);

  const provenanceLines: string[] = [];
  if (layer.sourceKind === 'external-dx') {
    provenanceLines.push('External OpenDX grid (user-imported)');
    provenanceLines.push('Source structure unverified (external OpenDX)');
  } else {
    const apbsVersion = grid?.solver?.version || appliedMatches?.apbsVersion || esApplied?.apbsVersion || 'unknown';
    const pdb2pqrVersion =
      grid?.provenance?.pdb2pqrVersion || appliedMatches?.pdb2pqrVersion || esApplied?.pdb2pqrVersion || 'unknown';
    const apbsParts = [`APBS ${apbsVersion}`];
    if (pdb2pqrVersion && pdb2pqrVersion !== 'unknown') apbsParts.push(`PDB2PQR ${pdb2pqrVersion}`);
    provenanceLines.push(apbsParts.join(' · '));
  }
  const prepSummary = grid?.provenance?.prepSummary;
  if (layer.sourceKind !== 'external-dx') {
    const prepBits: string[] = [];
    if (forcefield) prepBits.push(forcefield);
    if (ph) prepBits.push(`pH ${ph}`);
    if (typeof prepParams.dropWater === 'boolean') {
      prepBits.push(`drop water ${prepParams.dropWater ? 'yes' : 'no'}`);
    }
    if (prepBits.length > 0) provenanceLines.push(prepBits.join(' · '));
  } else if (appliedMatches?.fileName) {
    provenanceLines.push(`File: ${appliedMatches.fileName}`);
  }
  if (prepSummary) {
    if (
      prepSummary.atomRetentionVerified !== false &&
      typeof prepSummary.droppedAtomCount === 'number'
    ) {
      provenanceLines.push(
        `PDB2PQR heavy atoms: ${prepSummary.droppedAtomCount} dropped (verified; ${prepSummary.pqrAtomCount}/${prepSummary.inputAtomCount} total atoms)`,
      );
    } else {
      provenanceLines.push(
        `PDB2PQR atom retention unverified (${prepSummary.pqrAtomCount}/${prepSummary.inputAtomCount} total atoms)`,
      );
    }
    const warnings = Array.isArray(prepSummary.warnings) ? prepSummary.warnings : [];
    for (const w of warnings.slice(0, 3)) {
      if (w && typeof w === 'string') provenanceLines.push(`Warning: ${w}`);
    }
  }

  let coverage: ElectrostaticsThemeCoverage | null = null;
  try {
    const c = getElectrostaticsThemeCoverage(layer.fieldKey);
    if (c.total > 0) coverage = c;
  } catch {
    coverage = null;
  }

  return (
    <div
      key={layer.layerId}
      className={`ms-surface-color-key${themeClass}`}
      data-testid="electrostatics-legend"
      data-layer-id={layer.layerId}
      data-mode={layer.mode}
      role="group"
      aria-label="Electrostatic potential color key"
      title={grid?.cacheKey ? `Cache key: ${grid.cacheKey}` : undefined}
      data-job-id={layer.jobId ?? appliedMatches?.jobId ?? ''}
      data-cache-key={grid?.cacheKey ?? ''}
      data-units="kT/e"
      data-range-r={String(effectiveR)}
      data-palette={paletteId}
      data-source-kind={layer.sourceKind}
      data-theme-attached={esThemeAttached || Boolean(grid) ? 'true' : 'false'}
      data-cache-state={gridCacheState ?? 'persisted'}
      data-source-verified={layer.sourceKind === 'external-dx' ? 'false' : 'true'}
    >
      <div className="ms-surface-color-key__title">
        Electrostatic potential{' '}
        <span data-testid="electrostatics-legend-units" className="ms-surface-color-key__units">
          kT/e
        </span>
      </div>
      <div className="ms-surface-color-key__row">
        {combinedBadge(layer)}
        {staleBadge(stale)}
        {layer.objectIds.join(', ')}
      </div>
      <div
        className="ms-surface-color-key__swatch"
        data-testid="electrostatics-legend-swatch"
        style={{ background: paletteCssGradient(paletteId) }}
        aria-hidden="true"
      />
      <div className="ms-surface-color-key__ticks">
        <span data-testid="es-legend-min">{ticks.min}</span>
        <span data-testid="es-legend-mid">{ticks.mid}</span>
        <span data-testid="es-legend-max">{ticks.max}</span>
      </div>
      <div className="ms-surface-color-key__row" data-testid="electrostatics-legend-range">
        Range: −{formatRangeLabel(effectiveR)} to +{formatRangeLabel(effectiveR)} kT/e
      </div>
      <div className="ms-surface-color-key__row" data-testid="electrostatics-legend-polarity">
        {palettePolarityText(paletteId, effectiveR)}
      </div>
      {paramParts.length > 0 ? (
        <div className="ms-surface-color-key__meta" data-testid="electrostatics-legend-params">
          {paramParts.join(' · ')}
        </div>
      ) : null}
      <div className="ms-surface-color-key__meta" data-testid="electrostatics-legend-provenance">
        {provenanceLines.map((line, idx) => (
          <div key={idx}>{line}</div>
        ))}
      </div>
      {coverage && coverage.outOfGrid > 0 ? (
        <div className="ms-surface-color-key__meta" data-testid="electrostatics-legend-coverage">
          Outside grid ({Math.round((coverage.outOfGrid / Math.max(1, coverage.total)) * 100)}%): neutral grey
        </div>
      ) : null}
    </div>
  );
}

function hydroCard(
  layer: HydrophobicitySurfaceLayer,
  themeClass: string,
  gridCacheState: GridCacheStateValue | undefined,
  stale: boolean,
) {
  if (layer.showLegend === false) return null;
  const scale = HYDROPHOBICITY_SCALES.find((s) => s.id === layer.scaleId) ?? KYTE_DOOLITTLE_SCALE;
  if (scale.id === 'mlp') {
    if (
      !layer.fieldKey ||
      !isMlpFieldConsistentWithKey(getMlpGrid(layer.fieldKey), layer.fieldKey) ||
      gridCacheState === 'restoring' ||
      gridCacheState === 'missing'
    ) {
      return null;
    }
  }
  const paletteId: HydrophobicityPaletteId =
    layer.paletteId === 'blue-red' || layer.paletteId === 'gold-teal'
      ? layer.paletteId
      : 'lipophilicity';
  const palette = getHydrophobicityPalette(paletteId);
  const domain: [number, number] = [layer.domain[0], layer.domain[1]];

  return (
    <div
      key={layer.layerId}
      className={`ms-surface-color-key ms-surface-color-key--hydro${themeClass}`}
      data-testid="hydrophobicity-legend"
      data-layer-id={layer.layerId}
      data-mode={layer.mode}
      role="group"
      aria-label={`${scale.name} hydrophobicity legend`}
      data-scale-id={scale.id}
      data-palette={paletteId}
      data-cache-state={gridCacheState ?? 'persisted'}
    >
      <div className="ms-surface-color-key__title">
        <span className="ms-hydro-title-name">{scale.name}</span>
        <span className="ms-surface-color-key__units ms-hydro-unit">{scale.unit}</span>
      </div>
      <div className="ms-surface-color-key__row">
        {combinedBadge(layer)}
        {staleBadge(stale)}
        {layer.objectIds.join(', ')}
      </div>
      <div
        className="ms-surface-color-key__swatch"
        data-testid="hydrophobicity-colorbar"
        data-min={domain[0]}
        data-max={domain[1]}
        style={{ background: hydrophobicityColorbarCss(paletteId, domain) }}
        aria-hidden="true"
      />
      <div className="ms-surface-color-key__ticks">
        <span data-testid="hydrophob-legend-min">{formatHydrophobLegendTick(domain[0])}</span>
        {domain[0] < 0 && domain[1] > 0 ? <span>0</span> : null}
        <span data-testid="hydrophob-legend-max">{formatHydrophobLegendTick(domain[1])}</span>
      </div>
      <div className="ms-surface-color-key__row">{INTERPRETATION_TEXT}</div>
      <div className="ms-surface-color-key__row">
        {palette.negativeDirectionLabel} · {palette.positiveDirectionLabel}
      </div>
      <div className="ms-surface-color-key__unmapped" title={UNMAPPED_LEGEND_NOTE}>
        <span
          className="ms-surface-color-key__unmapped-swatch"
          data-testid="hydrophob-unmapped-swatch"
          style={{ backgroundColor: UNMAPPED_HYDROPHOBICITY_COLOR }}
          aria-hidden="true"
        />
        <span>{UNMAPPED_LEGEND_LABEL}</span>
        <span className="ms-sr-only">{UNMAPPED_LEGEND_NOTE}</span>
      </div>
      <div className="ms-surface-color-key__meta ms-hydro-citation">{scale.citation}</div>
    </div>
  );
}

export function SurfaceColorKey() {
  const surfaceColoring = useStudio((s) => s.surfaceColoring);
  const objects = useStudio((s) => s.objects);
  const background = useStudio((s) => s.lighting?.background) ?? '#ffffff';
  const esApplied = useElectrostaticsStore((s) => s.applied);
  const esThemeAttached = useElectrostaticsStore((s) => s.themeAttached);
  const byKey = useSurfaceGridStatusStore((s) => s.byKey);

  const sc = normalizeSurfaceColoring(surfaceColoring);
  const layers = orderedSurfaceLayers(sc);
  const isDark = hexLuminance(backgroundToHex(background)) < 0.45;
  const themeClass = isDark ? ' ms-surface-color-key--dark' : '';

  const cards: Array<React.ReactNode> = [];
  for (const layer of layers) {
    if (layer.visible === false) continue;
    const gridCacheState = layer.fieldKey ? byKey[layer.fieldKey]?.state : undefined;
    const stale = !isSurfaceLayerRevisionCurrent(objects, layer);
    if (layer.kind === 'electrostatics') {
      cards.push(esCard(layer, themeClass, esApplied, esThemeAttached, gridCacheState, stale));
    } else {
      cards.push(hydroCard(layer, themeClass, gridCacheState, stale));
    }
  }
  const nonNull = cards.filter(Boolean);
  if (!nonNull.length) return null;
  return (
    <div className="ms-surface-color-key-stack" data-testid="surface-color-key-stack">
      {nonNull}
    </div>
  );
}
