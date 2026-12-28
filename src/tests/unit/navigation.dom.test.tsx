/** @vitest-environment jsdom */
import { describe, expect, it } from 'vitest';
import { configureViewportNavigation } from '@/engine/navigation';
import { DefaultTrackballBindings } from 'molstar/lib/mol-canvas3d/controls/trackball.js';
import { Binding } from 'molstar/lib/mol-util/binding.js';
import { ButtonsType, ModifiersKeys } from 'molstar/lib/mol-util/input/input-observer.js';

const primary = ButtonsType.Flag.Primary;
const middle = ButtonsType.Flag.Auxilary;
const right = ButtonsType.Flag.Secondary;
const plain = ModifiersKeys.create();
const shift = ModifiersKeys.create({ shift: true });
const ctrl = ModifiersKeys.create({ control: true });

function fixture() {
  const bindings = { ...DefaultTrackballBindings };
  const canvas = { attribs: { trackball: { bindings } } } as Parameters<typeof configureViewportNavigation>[0];
  return { canvas, bindings };
}

describe('native Mol* shared navigation bindings', () => {
  it('uses one native trackball for middle, Shift+left, right and Ctrl+left pan', () => {
    const { canvas, bindings } = fixture();
    configureViewportNavigation(canvas);
    expect(canvas.attribs.trackball.bindings).toBe(bindings);
    for (const [button, modifiers] of [[middle, plain], [middle, shift], [primary, shift], [right, plain], [primary, ctrl]] as const) {
      expect(Binding.match(bindings.dragPan, button, modifiers)).toBe(true);
      expect(Binding.match(bindings.dragRotate, button, modifiers)).toBe(false);
      expect(Binding.match(bindings.dragFocusZoom, button, modifiers)).toBe(false);
    }
    expect(Binding.match(bindings.dragRotate, primary, plain)).toBe(true);
    expect(Binding.match(bindings.dragPan, primary, plain)).toBe(false);
    expect(bindings.dragFocusZoom).toBe(Binding.Empty);
    expect(bindings.scrollZoom).toBe(DefaultTrackballBindings.scrollZoom);
    expect(bindings.dragRotateZ).toBe(DefaultTrackballBindings.dragRotateZ);
  });

  it('does not modify other canvases or accumulate duplicate triggers', () => {
    const one = fixture();
    const two = fixture();
    configureViewportNavigation(one.canvas);
    const count = one.bindings.dragPan.triggers.length;
    configureViewportNavigation(one.canvas);
    expect(one.bindings.dragPan.triggers.length).toBe(count);
    expect(two.bindings.dragPan).toBe(DefaultTrackballBindings.dragPan);
    expect(two.bindings.dragFocusZoom).toBe(DefaultTrackballBindings.dragFocusZoom);
  });
});
