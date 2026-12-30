import { type AtomRecord } from '../../domain/atoms';
import {
  PALETTE_DICT,
  SPECTRUM_USAGE,
  lookupSpectrumPalette,
  paletteColorRgb,
  spectrumAnyColorNames,
  spectrumInterpolator,
} from '../../domain/spectrumPalettes';
import { ensureColors, resolveColorHex, type DomainState } from '../../domain/state';
import type { CommandContext, CommandHandler, CommandRunResult } from '../context';
import { argText, resolveTarget } from '../helpers';

/**
 * PyMOL `spectrum` alignment (commit 3250e7a3):
 * - `viewing.py:2065-2151` dispatch: palette shortcut lookup; if expression is not
 *   alphabetic (after stripping `_`) or palette is not a palette_dict shortcut hit,
 *   delegate to `spectrumany`.
 * - C discrete path: `Executive.cpp:4795-4985` (`ExecutiveSpectrum`) and
 *   `ObjectMolecule.cpp:9735-9780` (`OMOP_Spectrum`).
 * - Continuous Python path: `viewing.py:1978-2063` (`spectrumany`).
 *
 * MolStudio stores per-atom colors as `#rrggbb` strings, so C-path float RGB colors
 * are quantized to 8 bits (max 1/255 rounding error) and `spectrumany` truncates
 * `0xFF * v` like Python `int(0xFF * v)`. Both are labeled `approximate` rather
 * than `exact` for that reason. `partial_charge` (`pc`) and `formal_charge` (`fc`)
 * are explicitly unsupported because AtomRecord carries neither field.
 */

const SPECTRUM_KEYWORDS = [
  'expression',
  'palette',
  'selection',
  'minimum',
  'maximum',
  'byres',
  'quiet',
  'interpolation',
] as const;

type SpectrumKeyword = (typeof SPECTRUM_KEYWORDS)[number];

const NUMERIC_PROPERTIES = new Set(['b', 'q', 'resv', 'id', 'index']);
const ENUM_PROPERTIES = new Set(['chain', 'resn', 'name', 'elem', 'segi', 'alt', 'ss', 'model']);

export const SPECTRUM_SUPPORTED_EXPRESSIONS = [
  'count',
  'b',
  'q',
  'resv',
  'id',
  'index',
  'chain',
  'resn',
  'name',
  'elem',
  'segi',
  'alt',
  'ss',
  'model',
] as const;

function rgbFloatToHexRound(rgb: readonly number[]): string {
  const ch = (v: number) => Math.min(255, Math.max(0, Math.round(v * 255))).toString(16).padStart(2, '0');
  return `#${ch(rgb[0])}${ch(rgb[1])}${ch(rgb[2])}`;
}

function rgbFloatToHexTrunc(rgb: readonly number[]): string {
  const ch = (v: number) => Math.min(255, Math.max(0, Math.trunc(0xff * v))).toString(16).padStart(2, '0');
  return `#${ch(rgb[0])}${ch(rgb[1])}${ch(rgb[2])}`;
}

function hexToRgbFloat(hex: string): [number, number, number] {
  return [
    parseInt(hex.slice(1, 3), 16) / 255,
    parseInt(hex.slice(3, 5), 16) / 255,
    parseInt(hex.slice(5, 7), 16) / 255,
  ];
}

function parseOptionalFloat(raw: string | undefined, label: string): number | undefined {
  if (raw === undefined) return undefined;
  const text = argText(raw);
  if (!text) return undefined;
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)) {
    throw new Error(`spectrum: ${label} must be a number (got '${text}').`);
  }
  const value = Number(text);
  if (!Number.isFinite(value)) throw new Error(`spectrum: ${label} must be finite.`);
  return value;
}

function parseIntArg(raw: string | undefined, label: string, fallback: number): number {
  if (raw === undefined || argText(raw) === '') return fallback;
  const text = argText(raw);
  if (!/^[+-]?\d+$/.test(text)) throw new Error(`spectrum: ${label} must be an integer (got '${text}').`);
  return Number.parseInt(text, 10);
}

function normalizeNumericExpr(expr: string, aliases: Record<string, string>): string {
  return aliases[expr] ?? expr;
}

function assertChargeSupported(expr: string): void {
  if (expr === 'partial_charge') {
    throw new Error(
      "spectrum: expression 'pc' (partial_charge) is not supported because MolStudio atoms do not carry partial charges.",
    );
  }
  if (expr === 'formal_charge') {
    throw new Error(
      "spectrum: expression 'fc' (formal_charge) is not supported on atom properties because MolStudio AtomRecord does not carry formal charges.",
    );
  }
}

function selectedEntries(state: DomainState, selection: Map<string, Set<string>>) {
  const out: Array<{ objId: string; index: number; atom: AtomRecord; key: string }> = [];
  for (const obj of state.objects) {
    const keys = selection.get(obj.id);
    if (!keys || keys.size === 0) continue;
    for (let i = 0; i < obj.atoms.length; i++) {
      const atom = obj.atoms[i];
      if (keys.has(atom.key) && obj.byKey.has(atom.key)) {
        out.push({ objId: obj.id, index: i, atom, key: atom.key });
      }
    }
  }
  return out;
}

function dataMinMax(values: readonly number[]): [number, number] {
  let min = values[0];
  let max = values[0];
  for (let i = 1; i < values.length; i++) {
    const v = values[i];
    if (v < min) min = v;
    if (v > max) max = v;
  }
  return [min, max];
}

function sameResidue(a: AtomRecord, b: AtomRecord): boolean {
  return a.chain === b.chain && a.resi === b.resi;
}

interface PaintAccumulator {
  changed: number;
  painted: number;
}

function makePainter(state: DomainState): PaintAccumulator & { apply: (objId: string, key: string, hex: string) => void } {
  const acc: PaintAccumulator & { apply: (objId: string, key: string, hex: string) => void } = {
    changed: 0,
    painted: 0,
    apply(objId: string, key: string, hex: string) {
      const map = ensureColors(state, objId);
      if (map.get(key) !== hex) {
        // Re-insert so the newest assignment is last in Mol* overpaint order.
        map.delete(key);
        map.set(key, hex);
        acc.changed++;
      }
      acc.painted++;
    },
  };
  return acc;
}

function runDiscreteSpectrum(
  ctx: CommandContext,
  expressionRaw: string,
  paletteKey: string,
  selection: Map<string, Set<string>>,
  minimum: number | undefined,
  maximum: number | undefined,
  byres: boolean,
): CommandRunResult {
  const spec = PALETTE_DICT[paletteKey];
  const [prefix, , first, last] = spec;
  const nColor = Math.abs(first - last) + 1;
  const colorHex: string[] = [];
  for (let a = 0; a < nColor; a++) {
    const b = first + Math.trunc(((last - first) * a) / (nColor - 1));
    colorHex.push(rgbFloatToHexRound(paletteColorRgb(prefix, b)));
  }

  const entries = selectedEntries(ctx.state, selection);
  const nAtom = entries.length;
  if (nAtom === 0) {
    return { status: 'noop', message: `Spectrum: selection matched no atoms.` };
  }

  const values: number[] = new Array(nAtom);
  if (expressionRaw === 'count') {
    for (let a = 0; a < nAtom; a++) values[a] = a + 1;
  } else {
    const expr = normalizeNumericExpr(expressionRaw, {
      pc: 'partial_charge',
      fc: 'formal_charge',
      resi: 'resv',
    });
    assertChargeSupported(expr);
    const enumMap = new Map<string, number>();
    for (let a = 0; a < nAtom; a++) {
      const { atom, index } = entries[a];
      if (NUMERIC_PROPERTIES.has(expr)) {
        if (expr === 'b') values[a] = atom.bfactor;
        else if (expr === 'q') values[a] = atom.occupancy;
        else if (expr === 'resv') values[a] = atom.resSeq;
        else if (expr === 'id') values[a] = atom.id;
        else values[a] = index + 1;
      } else if (ENUM_PROPERTIES.has(expr)) {
        const strVal =
          expr === 'chain'
            ? atom.chain
            : expr === 'resn'
              ? atom.resn
              : expr === 'name'
                ? atom.name
                : expr === 'elem'
                  ? atom.elem
                  : expr === 'segi'
                    ? atom.segi
                    : expr === 'alt'
                      ? atom.altloc
                      : expr === 'ss'
                        ? atom.ss
                        : atom.objectId;
        let code = enumMap.get(strVal);
        if (code === undefined) {
          code = enumMap.size;
          enumMap.set(strVal, code);
        }
        values[a] = code;
      } else {
        throw new Error(
          `Unknown expression: ${expressionRaw} (supported: ${SPECTRUM_SUPPORTED_EXPRESSIONS.join(', ')}, resi).`,
        );
      }
    }
  }

  let min: number;
  let max: number;
  if (minimum === undefined || maximum === undefined) {
    [min, max] = dataMinMax(values);
  } else if (maximum < minimum) {
    [min, max] = dataMinMax(values);
  } else {
    min = minimum;
    max = maximum;
  }
  let range = max - min;
  if (range === 0) range = 1;

  const painter = makePainter(ctx.state);
  let idx = 0;
  for (const obj of ctx.state.objects) {
    const selKeys = selection.get(obj.id);
    if (!selKeys || selKeys.size === 0) continue;
    let lastAtom: AtomRecord | null = null;
    for (let a = 0; a < obj.atoms.length; a++) {
      const atom = obj.atoms[a];
      if (!selKeys.has(atom.key) || !obj.byKey.has(atom.key)) continue;
      let skip = false;
      if (byres && lastAtom !== null && sameResidue(atom, lastAtom)) skip = true;
      if (!skip) {
        let c = Math.trunc(0.49999 + ((nColor - 1) * (values[idx] - min)) / range);
        if (c < 0) c = 0;
        if (c >= nColor - 1) c = nColor - 2;
        const hex = colorHex[c];
        painter.apply(obj.id, atom.key, hex);
        if (byres) {
          for (let off = a - 1; off >= 0; off--) {
            const other = obj.atoms[off];
            if (!sameResidue(atom, other)) break;
            painter.apply(obj.id, other.key, hex);
          }
          for (let off = a + 1; off < obj.atoms.length; off++) {
            const other = obj.atoms[off];
            if (!sameResidue(atom, other)) break;
            painter.apply(obj.id, other.key, hex);
          }
        }
        lastAtom = atom;
      }
      idx++;
    }
  }

  if (painter.changed > 0) ctx.markChanged();
  const byresNote = byres ? ', byres=1' : '';
  return {
    status: painter.changed > 0 ? 'ok' : 'noop',
    message: `Spectrum: range (${min} to ${max}), ${expressionRaw} with ${paletteKey} on ${nAtom} atoms${byresNote}.`,
  };
}

function runSpectrumAny(
  ctx: CommandContext,
  expressionRaw: string,
  paletteRaw: string,
  selection: Map<string, Set<string>>,
  minimum: number | undefined,
  maximum: number | undefined,
  interpolation: string,
): CommandRunResult {
  const { fromRgb, toRgb } = spectrumInterpolator(interpolation);
  const names = spectrumAnyColorNames(paletteRaw);
  if (names.length < 2) {
    throw new Error(`spectrum: please provide at least 2 colors (got '${paletteRaw}').`);
  }
  const hexColors: string[] = [];
  const interpColors: Array<readonly number[]> = [];
  for (const name of names) {
    const hex = resolveColorHex(name, ctx.state.customColors);
    if (!hex) throw new Error(`spectrum: unknown color '${name}'.`);
    hexColors.push(hex);
    interpColors.push(fromRgb(hexToRgbFloat(hex)));
  }

  const expression = normalizeNumericExpr(expressionRaw, {
    pc: 'partial_charge',
    fc: 'formal_charge',
    resi: 'resv',
  });
  assertChargeSupported(expression);

  const entries = selectedEntries(ctx.state, selection);
  if (entries.length === 0) {
    return { status: 'noop', message: `Spectrum: selection matched no atoms.` };
  }

  let eList: Array<number | string>;
  if (expression === 'count') {
    eList = entries.map((_, i) => i);
  } else if (NUMERIC_PROPERTIES.has(expression)) {
    eList = entries.map(({ atom, index }) => {
      if (expression === 'b') return atom.bfactor;
      if (expression === 'q') return atom.occupancy;
      if (expression === 'resv') return atom.resSeq;
      if (expression === 'id') return atom.id;
      return index + 1;
    });
  } else if (ENUM_PROPERTIES.has(expression)) {
    eList = entries.map(({ atom }) =>
      expression === 'chain'
        ? atom.chain
        : expression === 'resn'
          ? atom.resn
          : expression === 'name'
            ? atom.name
            : expression === 'elem'
              ? atom.elem
              : expression === 'segi'
                ? atom.segi
                : expression === 'alt'
                  ? atom.altloc
                  : expression === 'ss'
                    ? atom.ss
                    : atom.objectId,
    );
  } else {
    throw new Error(
      `Unknown expression: ${expressionRaw} (supported: ${SPECTRUM_SUPPORTED_EXPRESSIONS.join(', ')}, resi).`,
    );
  }

  let vList: number[] = [];
  let numeric = true;
  for (const v of eList) {
    if (typeof v === 'number') {
      vList.push(v);
      continue;
    }
    const trimmed = v.trim();
    if (trimmed !== '' && /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)) {
      vList.push(Number(trimmed));
    } else {
      numeric = false;
      break;
    }
  }
  if (!numeric) {
    const sortedUnique = Array.from(new Set(eList.map(String))).sort();
    vList = eList.map((v) => sortedUnique.indexOf(String(v)));
  }

  if (vList.length === 0) {
    return { status: 'noop', message: 'Spectrum: selection matched no atoms.' };
  }

  const min = minimum ?? dataMinMax(vList)[0];
  const max = maximum ?? dataMinMax(vList)[1];
  const valRange = max - min;

  const painter = makePainter(ctx.state);
  if (valRange === 0) {
    for (const { objId, key } of entries) painter.apply(objId, key, hexColors[0]);
    if (painter.changed > 0) ctx.markChanged();
    return {
      status: painter.changed > 0 ? 'ok' : 'noop',
      message: `Spectrum: range (${min} to ${max}), ${expressionRaw} with ${names.join(' ')} on ${entries.length} atoms.`,
    };
  }

  const nColors = interpColors.length;
  for (let k = 0; k < entries.length; k++) {
    const { objId, key } = entries[k];
    let v = (vList[k] - min) / valRange;
    v = Math.min(1, Math.max(0, v)) * (nColors - 1);
    const i = Math.min(Math.trunc(v), nColors - 2);
    const p = v - i;
    const c0 = interpColors[i];
    const c1 = interpColors[i + 1];
    const blended: [number, number, number] = [
      c1[0] * p + c0[0] * (1 - p),
      c1[1] * p + c0[1] * (1 - p),
      c1[2] * p + c0[2] * (1 - p),
    ];
    painter.apply(objId, key, rgbFloatToHexTrunc(toRgb(blended)));
  }

  if (painter.changed > 0) ctx.markChanged();
  return {
    status: painter.changed > 0 ? 'ok' : 'noop',
    message: `Spectrum: range (${min} to ${max}), ${expressionRaw} with ${names.join(' ')} on ${entries.length} atoms.`,
  };
}

export const spectrumHandler: CommandHandler = (ctx, args) => {
  if (args.length > SPECTRUM_KEYWORDS.length) throw new Error(`Usage: ${SPECTRUM_USAGE}`);
  const slots = new Map<SpectrumKeyword, string>();
  const assign = (key: SpectrumKeyword, raw: string) => {
    if (slots.has(key)) throw new Error(`spectrum: multiple values for argument '${key}'.`);
    slots.set(key, raw);
  };
  for (let i = 0; i < args.length; i++) {
    const raw = args[i];
    const eq = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*([\s\S]*)$/.exec(raw.trim());
    if (eq && (SPECTRUM_KEYWORDS as readonly string[]).includes(eq[1])) {
      assign(eq[1] as SpectrumKeyword, eq[2]);
      continue;
    }
    assign(SPECTRUM_KEYWORDS[i], raw);
  }

  const rawExpr = slots.get('expression');
  const expression = rawExpr !== undefined && argText(rawExpr) !== '' ? argText(rawExpr) : 'count';
  const rawPalette = slots.get('palette');
  const paletteInput = rawPalette !== undefined && argText(rawPalette) !== '' ? argText(rawPalette) : 'rainbow';

  const minimum = parseOptionalFloat(slots.get('minimum'), 'minimum');
  const maximum = parseOptionalFloat(slots.get('maximum'), 'maximum');
  const byres = parseIntArg(slots.get('byres'), 'byres', 0) !== 0;
  parseIntArg(slots.get('quiet'), 'quiet', 1);
  const interpolationRaw = slots.get('interpolation');
  const interpolation = interpolationRaw !== undefined ? argText(interpolationRaw) : 'rgb';

  const rawSelection = slots.get('selection');
  const selectionArg =
    rawSelection !== undefined && argText(rawSelection) !== '' ? rawSelection : undefined;
  const target = resolveTarget(ctx, selectionArg);

  let palette = paletteInput;
  const paletteHit = lookupSpectrumPalette(paletteInput);
  if (paletteHit) palette = paletteHit;

  const exprIsAlpha = /^[A-Za-z]+$/.test(expression.replace(/_/g, ''));

  if (!exprIsAlpha || !paletteHit) {
    return runSpectrumAny(ctx, expression, palette, target.selection, minimum, maximum, interpolation);
  }

  return runDiscreteSpectrum(ctx, expression, palette, target.selection, minimum, maximum, byres);
};
