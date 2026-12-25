/**
 * Shared viewport navigation uses Mol*'s native trackball and InputObserver.
 * Keeping the complete mouse down/move/up sequence in one observer avoids
 * stale drag state, phantom clicks, and pointer/mouse compatibility-event
 * races after a Shift+left or middle pan.
 */
import type { Canvas3D } from 'molstar/lib/mol-canvas3d/canvas3d.js';
import { Binding } from 'molstar/lib/mol-util/binding.js';
import { ButtonsType, ModifiersKeys } from 'molstar/lib/mol-util/input/input-observer.js';

/**
 * Mol* v5's per-canvas trackball attribs exposes its live bindings object.
 * Update the two bindings in place (do not replace the object: the native
 * TrackballControls retains that reference). Preserve all other bindings,
 * including right-drag and Ctrl+left pan, rotation and wheel zoom.
 */
export function configureViewportNavigation(canvas: Pick<Canvas3D, 'attribs'>): void {
  const b = canvas.attribs.trackball.bindings;
  const middle = Binding.Trigger(ButtonsType.Flag.Auxilary);
  const shiftLeft = Binding.Trigger(ButtonsType.Flag.Primary, ModifiersKeys.create({ shift: true }));
  // Idempotent if the same canvas is configured again.
  const triggers = b.dragPan.triggers.filter(t =>
    !(t.buttons === middle.buttons && !t.modifiers) &&
    !(t.buttons === shiftLeft.buttons && t.modifiers && ModifiersKeys.areEqual(t.modifiers, shiftLeft.modifiers!)),
  );
  b.dragPan = Binding([...triggers, middle, shiftLeft], 'Pan', 'Drag using ${triggers}');
  b.dragFocusZoom = Binding.Empty;
}
