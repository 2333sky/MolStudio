/**
 * Native Mol* annotation shapes (labels, measurement/interaction lines,
 * pocket markers). Everything here lives in the 3D scene graph — attached
 * under the structure cell — so it is rigidly fixed to the atoms: rotating,
 * zooming or panning the camera never drags or lags the annotations, exactly
 * like PyMOL's CGO/label objects and Mol*'s own interaction visuals.
 */
import { LinesBuilder } from 'molstar/lib/mol-geo/geometry/lines/lines-builder.js';
import { Lines } from 'molstar/lib/mol-geo/geometry/lines/lines.js';
import { TextBuilder } from 'molstar/lib/mol-geo/geometry/text/text-builder.js';
import { Text } from 'molstar/lib/mol-geo/geometry/text/text.js';
import { SpheresBuilder } from 'molstar/lib/mol-geo/geometry/spheres/spheres-builder.js';
import { Spheres } from 'molstar/lib/mol-geo/geometry/spheres/spheres.js';
import { Shape } from 'molstar/lib/mol-model/shape/shape.js';
import { PluginStateObject as SO } from 'molstar/lib/mol-plugin-state/objects.js';
import { StateTransforms } from 'molstar/lib/mol-plugin-state/transforms.js';
import { StateTransformer } from 'molstar/lib/mol-state/index.js';
import { ParamDefinition as PD } from 'molstar/lib/mol-util/param-definition.js';
import { Color } from 'molstar/lib/mol-util/color/index.js';
import { Vec3 } from 'molstar/lib/mol-math/linear-algebra.js';


export interface AnnotationText {
  text: string;
  x: number;
  y: number;
  z: number;
  /** Optional per-label color (defaults to a readable ink color). */
  color?: string;
}

export interface AnnotationLine {
  ax: number;
  ay: number;
  az: number;
  bx: number;
  by: number;
  bz: number;
  dashed?: boolean;
  color: string;
  label?: string;
}

export interface AnnotationMarker {
  x: number;
  y: number;
  z: number;
  color: string;
  label: string;
}

const INK = Color(0x1f2937);

function hexColor(hex: string | undefined, fallback: Color): Color {
  if (!hex) return fallback;
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  return m ? Color(parseInt(m[1], 16)) : fallback;
}

export function buildTextShape(entries: AnnotationText[], sizeFactor = 1): Shape<Text> | null {
  if (entries.length === 0) return null;
  const builder = TextBuilder.create({ sizeFactor }, entries.length, Math.max(1, entries.length / 2));
  const colors: Color[] = [];
  entries.forEach((e, i) => {
    // depth/scale are relative; group = index so colors can vary per label.
    builder.add(e.text, e.x, e.y, e.z, 1, 1, i);
    colors.push(hexColor(e.color, INK));
  });
  const geometry = builder.getText();
  return Shape.create(
    'molstudio-labels',
    entries,
    geometry,
    (group) => colors[group] ?? INK,
    () => 1,
    (group) => entries[group]?.text ?? '',
  );
}

export function buildLinesShape(segments: AnnotationLine[]): Shape<Lines> | null {
  if (segments.length === 0) return null;
  const builder = LinesBuilder.create(segments.length * 4, segments.length);
  const colors: Color[] = [];
  const start = Vec3();
  const end = Vec3();
  segments.forEach((s, i) => {
    Vec3.set(start, s.ax, s.ay, s.az);
    Vec3.set(end, s.bx, s.by, s.bz);
    if (s.dashed) {
      // Mol*'s interaction style: short fixed-length dashes along the bond.
      builder.addFixedLengthDashes(start, end, 0.35, i);
    } else {
      builder.addVec(start, end, i);
    }
    colors.push(hexColor(s.color, INK));
  });
  const geometry = builder.getLines();
  return Shape.create(
    'molstudio-lines',
    segments,
    geometry,
    (group) => colors[group] ?? INK,
    () => 1,
    (group) => segments[group]?.label ?? '',
  );
}

export function buildMarkersShape(markers: AnnotationMarker[]): Shape<Spheres> | null {
  if (markers.length === 0) return null;
  const builder = SpheresBuilder.create(markers.length * 2, markers.length);
  const colors: Color[] = [];
  markers.forEach((m, i) => {
    builder.add(m.x, m.y, m.z, i);
    colors.push(hexColor(m.color, INK));
  });
  const geometry = builder.getSpheres();
  return Shape.create(
    'molstudio-markers',
    markers,
    geometry,
    (group) => colors[group] ?? INK,
    () => 1,
    (group) => markers[group]?.label ?? '',
  );
}

type AnyShape = Shape<Text> | Shape<Lines> | Shape<Spheres>;

function geometryUtilsFor(shape: AnyShape) {
  if (shape.geometry.kind === 'text') return Text.Utils;
  if (shape.geometry.kind === 'lines') return Lines.Utils;
  return Spheres.Utils;
}

function geometryParamsFor(shape: AnyShape) {
  if (shape.geometry.kind === 'text') return Text.Params;
  if (shape.geometry.kind === 'lines') return Lines.Params;
  return Spheres.Params;
}

const MolStudioShape = StateTransformer.builderFactory('molstudio')({
  name: 'molstudio-annotation-shape',
  display: 'MolStudio Annotation',
  from: SO.Root,
  to: SO.Shape.Provider,
  params: {
    shape: PD.Value<AnyShape>(null as unknown as AnyShape, { isHidden: true }),
    label: PD.Text('annotation'),
  },
})({
  apply({ params }) {
    const shape = params.shape;
    return new SO.Shape.Provider(
      {
        label: params.label,
        data: shape,
        params: geometryParamsFor(shape),
        getShape: () => shape,
        geometryUtils: geometryUtilsFor(shape),
      },
      { label: params.label },
    );
  },
});

/**
 * Adds a shape provider + its 3D representation under `parentRef` to the
 * given state-tree builder. Returns refs deepest-first so the caller can
 * delete them children-first.
 */
export function applyAnnotationShape(
  b: any,
  parentRef: string,
  refBase: string,
  shape: AnyShape,
  reprParams: Record<string, unknown> = {},
): string[] {
  const providerRef = `${refBase}/shape`;
  const reprRef = `${refBase}/repr`;
  b.to(parentRef).apply(MolStudioShape as any, { shape, label: refBase } as any, { ref: providerRef });
  b.to(providerRef).apply(
    StateTransforms.Representation.ShapeRepresentation3D as any,
    reprParams as any,
    { ref: reprRef },
  );
  return [reprRef, providerRef];
}