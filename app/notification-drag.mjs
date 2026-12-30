// Work-area coordinates in DIPs. Decide orientation from the pointer, never
// from the resized window. Otherwise the new long edge can immediately turn
// the dock back again, especially near a corner or on a narrow display.
export const snapDistance = 24;
const leaveDistance = 44;
const cornerBias = 10;

export function dragEdge(area, point, previous) {
  const x = Math.min(area.width, Math.max(0, point.x - area.x));
  const y = Math.min(area.height, Math.max(0, point.y - area.y));
  const gaps = { top: y, bottom: area.height - y, left: x, right: area.width - x };
  let nearest;
  for (const side of Object.keys(gaps)) {
    if (gaps[side] <= snapDistance && (!nearest || gaps[side] < gaps[nearest])) nearest = side;
  }
  if (previous && gaps[previous] <= leaveDistance && (!nearest || gaps[nearest] + cornerBias >= gaps[previous])) return previous;
  return nearest;
}

// Preserve the same point along the row of agent buttons as it turns.
// Traditional reflows upright text, so keep its relative position on each axis.
export function grabPoint(bar, point, vertical) {
  const x = (point.x - bar.x) / bar.width;
  const y = (point.y - bar.y) / bar.height;
  return (size, turned) => {
    const swap = vertical !== turned;
    return { x: Math.round(size.width * (swap ? y : x)), y: Math.round(size.height * (swap ? x : y)) };
  };
}
