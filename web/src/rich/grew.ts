// A diagram is drawn a moment after its words. A view that was at its end then stays at its end; one whose reader had
// moved up stays where it is. Opening something is the reader's own act and moves nothing, so only this is followed.
const GREW = "rich-grew";

/** Told by what has just been drawn, once it has its size. */
export const grew = (from: Element | null) => from?.dispatchEvent(new CustomEvent(GREW, { bubbles: true }));

// What the reader opened or folded themselves. The view stays where it is, and learns that its end is somewhere else now:
// one that still believed to be at its end would jump there with the next line that arrives.
const FOLDED = "rich-folded";

/** Told once something was opened or folded, with its new size. */
export const folded = (from: Element | null) => from?.dispatchEvent(new CustomEvent(FOLDED, { bubbles: true }));

/** `look` is called after any part of the view was opened or folded, also a native disclosure. */
export function onFolded(view: Element, look: () => void): () => void {
  view.addEventListener(FOLDED, look);
  // Its event doesn't bubble, and is seen on its way down.
  view.addEventListener("toggle", look, true);
  return () => {
    view.removeEventListener(FOLDED, look);
    view.removeEventListener("toggle", look, true);
  };
}

export function onGrew(view: Element, follow: () => void): () => void {
  view.addEventListener(GREW, follow);
  return () => view.removeEventListener(GREW, follow);
}
