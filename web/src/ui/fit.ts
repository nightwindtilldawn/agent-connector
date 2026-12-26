// Where something that opens beside its button has to move so that it is all in the window (overlay.tsx, Menu).
// Pure, tested in test/ui-press.test.ts.

/**
 * How far to move what spans `from`..`to` along one axis so that it lies within 0..`within`, `margin` from each
 * edge. Nothing when it is inside already. What is wider than the room it has starts at the near margin: its
 * beginning is what is read first.
 */
export function shiftInto(from: number, to: number, within: number, margin = 8): number {
  const over = to - (within - margin);
  const moved = over > 0 ? -over : 0;
  return from + moved < margin ? margin - from : moved;
}
