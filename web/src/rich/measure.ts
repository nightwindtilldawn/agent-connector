// How wide a chart's own texts are, so that room is left for them and none is drawn over another.
let pen: CanvasRenderingContext2D | null | undefined;

function ready(): CanvasRenderingContext2D | null {
  if (pen !== undefined) return pen;
  if (typeof document === "undefined") return null;
  pen = document.createElement("canvas").getContext("2d");
  // The size and face of `.rich-plot svg` in rich.css.
  if (pen) pen.font = `11.5px ${getComputedStyle(document.documentElement).getPropertyValue("--font-ui") || "sans-serif"}`;
  return pen;
}

/** In pixels, rounded up. Without a page to measure in (a test), about as wide as such a text is. */
export const wide = (text: string): number => Math.ceil(ready()?.measureText(text).width ?? text.length * 6.6) + 1;

/** The text, or as much of its beginning as fits. */
export function cut(text: string, room: number): string {
  if (wide(text) <= room) return text;
  let end = Math.min(text.length - 1, Math.ceil(room / 3));
  while (end > 1 && wide(`${text.slice(0, end)}…`) > room) end--;
  return `${text.slice(0, end).trimEnd()}…`;
}

/**
 * Which of the marks at `at` (the middles of texts `widths` wide) are named: all of them, or every second, and so on,
 * evenly from the first to the last. Where not even those two fit beside each other, the last alone.
 */
export function named(at: number[], widths: number[], gap = 8): boolean[] {
  const last = at.length - 1;
  for (let step = 1; step <= last; step++) {
    if (last % step) continue;
    let fits = true;
    for (let i = step; i <= last && fits; i += step) fits = at[i] - widths[i] / 2 - (at[i - step] + widths[i - step] / 2) >= gap;
    if (fits) return at.map((_, i) => i % step === 0);
  }
  return at.map((_, i) => i === last);
}
