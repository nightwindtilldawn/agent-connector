// A diagram is drawn a moment after its words. A view that was at its end then stays at its end; one whose reader had
// moved up stays where it is. Opening something is the reader's own act and moves nothing, so only this is followed.
const GREW = "rich-grew";

/** Told by what has just been drawn, once it has its size. */
export const grew = (from: Element | null) => from?.dispatchEvent(new CustomEvent(GREW, { bubbles: true }));

export function onGrew(view: Element, follow: () => void): () => void {
  view.addEventListener(GREW, follow);
  return () => view.removeEventListener(GREW, follow);
}
