/**
 * Mol* vertex ColorTheme for trilinear electrostatic potential on molecular
 * surfaces (`'ms-electrostatics'`).
 *
 * - granularity `'vertex'` samples local mesh vertex positions in the PDB Å frame
 *   (Mol* `unit.conformation.operator` identity checked by adapter before apply).
 * - `preferSmoothing: false` and representation `smoothColors: off` keep exact
 *   per-vertex potential values (no averaging of discrete classes).
 * - Grid data is resolved once per `factory` call from the bounded LRU
 *   (`electrostaticGridStore`), never copied into theme params or scene JSON.
 * - Only valid potentials from a validated grid are colored. When the field key
 *   is unknown (e.g. LRU eviction), every vertex returns the neutral fallback
 *   gray — never an invented potential value.
 */
import { ColorTheme } from 'molstar/lib/mol-theme/color.js';
import type { ThemeDataContext, ThemeProvider } from 'molstar/lib/mol-theme/theme.js';
import type { Location } from 'molstar/lib/mol-model/location.js';
import { isPositionLocation } from 'molstar/lib/mol-geo/util/location-iterator.js';
import { Color } from 'molstar/lib/mol-util/color/index.js';
import { ParamDefinition as PD } from 'molstar/lib/mol-util/param-definition.js';
import {
  DEFAULT_ELECTROSTATICS_PALETTE,
  FALLBACK_POTENTIAL_COLOR,
  createPaletteColorFn,
  normalizePaletteId,
  type PaletteId,
} from './palette';
import { electrostaticGridStore } from './sampling';

export const ELECTROSTATICS_THEME_NAME = 'ms-electrostatics';

const PARAMS = {
  fieldKey: PD.Text('', {
    label: 'Grid field key',
    description: 'In-memory electrostatic grid store key (never serialized into scene JSON)',
  }),
  paletteId: PD.Select<PaletteId>(DEFAULT_ELECTROSTATICS_PALETTE, [
    ['red-white-blue', 'Red – White – Blue'],
    ['blue-white-red', 'Blue – White – Red'],
  ]),
  domain: PD.Interval([-5, 5] as [number, number]),
  fallbackColor: PD.Color(FALLBACK_POTENTIAL_COLOR, {
    label: 'Fallback color',
    description: 'Used only for non-position locations or an unavailable cached grid',
  }),
};

export type ElectrostaticsThemeParams = typeof PARAMS;
export type ElectrostaticsColorThemeProps = PD.Values<ElectrostaticsThemeParams>;

const factory: ColorTheme.Factory<ElectrostaticsThemeParams, 'vertex'> = (_ctx, props) => {
  // Hoist lookups out of the per-vertex color callback. `peek` avoids mutating
  // LRU order during theme construction; grids are immutable once stored.
  const entry = props.fieldKey ? electrostaticGridStore.peek(props.fieldKey) : undefined;
  const sampleClamped = entry ? entry.sampleClamped : null;
  const paletteColor = createPaletteColorFn(normalizePaletteId(props.paletteId), props.domain);
  const fallback = props.fallbackColor ?? FALLBACK_POTENTIAL_COLOR;

  return {
    factory,
    props,
    granularity: 'vertex',
    preferSmoothing: false,
    legend: undefined,
    color: (loc: Location): Color => {
      if (!sampleClamped || !isPositionLocation(loc)) return fallback;
      const p = loc.position;
      const value = sampleClamped(p[0], p[1], p[2]);
      return paletteColor(value);
    },
  };
};

export const electrostaticsColorThemeProvider: ThemeProvider<
  ColorTheme<ElectrostaticsThemeParams, 'vertex'>,
  ElectrostaticsThemeParams
> = {
  name: ELECTROSTATICS_THEME_NAME,
  label: 'Electrostatic potential (kT/e)',
  category: ColorTheme.Category.Misc,
  factory,
  getParams: () => PARAMS,
  defaultValues: PD.getDefaultValues(PARAMS),
  isApplicable: (ctx: ThemeDataContext) => !!ctx.structure,
};

type RegistryLike = Pick<ColorTheme.Registry, 'has' | 'add' | 'get' | 'remove'>;

function resolveRegistry(target: RegistryLike | { representation: any }): RegistryLike {
  if (target && typeof (target as RegistryLike).add === 'function' && typeof (target as RegistryLike).has === 'function') {
    return target as RegistryLike;
  }
  const reg = (target as { representation?: any })?.representation?.structure?.themes?.colorThemeRegistry;
  if (!reg) throw new Error('Electrostatics color theme requires a Mol* colorThemeRegistry');
  return reg as RegistryLike;
}

/** Register (idempotently) `'ms-electrostatics'` on a color theme registry or plugin. */
export function registerElectrostaticsColorTheme(
  target: RegistryLike | { representation: any },
): typeof electrostaticsColorThemeProvider {
  const registry = resolveRegistry(target);
  if (!registry.has(electrostaticsColorThemeProvider)) {
    registry.add(electrostaticsColorThemeProvider);
  }
  return electrostaticsColorThemeProvider;
}

export function unregisterElectrostaticsColorTheme(
  target: RegistryLike | { representation: any },
): void {
  const registry = resolveRegistry(target);
  if (registry.has(electrostaticsColorThemeProvider)) {
    registry.remove(electrostaticsColorThemeProvider);
  }
}
