/**
 * Mol*'s own interaction-type colors, keyed by the label `interactionTypeLabel()`
 * returns (`mol-model-props/computed/interactions/common.js`). The hexes are
 * copied from `InteractionTypeColorTheme` (`mol-model-props/computed/themes/
 * interaction-type.js`) so the 3D visuals, our distance labels and the legend
 * always agree with what Mol* draws.
 */
export const INTERACTION_TYPE_COLORS: Readonly<Record<string, string>> = {
  'Hydrogen Bond': '#2b83ba',
  'Hydrophobic Contact': '#808080',
  'Halogen Bond': '#40ffbf',
  'Ionic Interaction': '#f0c814',
  'Metal Coordination': '#8c4099',
  'Cation-Pi Interaction': '#ff8000',
  'Pi Stacking': '#8cb366',
  'Weak Hydrogen Bond': '#c5ddec',
};

/** Legend order, matching Mol*'s own color table. */
export const INTERACTION_TYPE_ORDER: readonly string[] = Object.keys(INTERACTION_TYPE_COLORS);

/** Compact legend labels; the full label stays in tooltips. */
export const INTERACTION_TYPE_SHORT: Readonly<Record<string, string>> = {
  'Hydrogen Bond': 'H-bond',
  'Hydrophobic Contact': 'Hydrophobic',
  'Halogen Bond': 'Halogen',
  'Ionic Interaction': 'Ionic',
  'Metal Coordination': 'Metal',
  'Cation-Pi Interaction': 'Cation-π',
  'Pi Stacking': 'π-stacking',
  'Weak Hydrogen Bond': 'Weak H-bond',
};

/** Geometric screen candidate labels mapped to their base category colors. */
const CANDIDATE_CATEGORY_COLORS: Readonly<Record<string, string>> = {
  'H-bond candidate': INTERACTION_TYPE_COLORS['Hydrogen Bond']!,
  'Salt bridge candidate': INTERACTION_TYPE_COLORS['Ionic Interaction']!,
  'Hydrophobic candidate': INTERACTION_TYPE_COLORS['Hydrophobic Contact']!,
  'H-bond': INTERACTION_TYPE_COLORS['Hydrogen Bond']!,
  'Salt bridge': INTERACTION_TYPE_COLORS['Ionic Interaction']!,
  Hydrophobic: INTERACTION_TYPE_COLORS['Hydrophobic Contact']!,
};

/** Mol*'s fallback for an unknown interaction type. */
export const INTERACTION_FALLBACK_COLOR = '#cccccc';

export function interactionColor(category: string | undefined, fallback = INTERACTION_FALLBACK_COLOR): string {
  return (category && (INTERACTION_TYPE_COLORS[category] || CANDIDATE_CATEGORY_COLORS[category])) || fallback;
}
