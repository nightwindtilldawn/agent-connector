// The page's side of drawing a diagram: one worker, started with the first diagram and asked one at a time. One that
// takes too long is ended with its worker, and the next diagram gets a new one. What was drawn is kept, by its text and
// the theme's colours.
import type { DiagramAnswer, DiagramRequest } from "./diagram-worker.ts";

export type Drawn = { picture: string; width: number; height: number; type: string } | { why: string };

/** Longer than this isn't drawn. */
export const MAX_DIAGRAM = 20_000;
const PATIENCE_MS = 10_000;
const KEPT = 60;
const GONE = "The part that draws diagrams couldn't be loaded. Reload the page to try again.";
const SLOW = "Drawing it took too long.";

const kept = new Map<string, Promise<Drawn>>();
let worker: Worker | null = null;
let last: Promise<unknown> = Promise.resolve();
let made = 0;

/** An SVG as the address of a picture. A picture runs no script and loads nothing, whatever its text says. */
export const pictureOf = (svg: string) => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;

function ask(request: Omit<DiagramRequest, "id">): Promise<Drawn> {
  return new Promise((done) => {
    const id = ++made;
    let mine: Worker;
    try {
      worker ??= new Worker(new URL("./diagram-worker.ts", import.meta.url), { type: "module" });
      mine = worker;
    } catch {
      return done({ why: "This browser can't draw it." });
    }
    const finish = (drawn: Drawn, end = false) => {
      clearTimeout(timer);
      mine.removeEventListener("message", answered);
      mine.removeEventListener("error", failed);
      if (end) {
        mine.terminate();
        if (worker === mine) worker = null;
      }
      done(drawn);
    };
    const answered = ({ data }: MessageEvent<DiagramAnswer>) => {
      if (data.id !== id) return;
      finish(
        "svg" in data
          ? { picture: pictureOf(data.svg), width: data.width, height: data.height, type: data.type }
          : { why: /dynamically imported module/.test(data.error) ? GONE : data.error },
      );
    };
    // The page can be older than the engine that serves it: the worker's file is gone then, until the page is loaded again.
    const failed = () => finish({ why: GONE }, true);
    const timer = setTimeout(() => finish({ why: SLOW }, true), PATIENCE_MS);
    mine.addEventListener("message", answered);
    mine.addEventListener("error", failed);
    mine.postMessage({ ...request, id } satisfies DiagramRequest);
  });
}

export function drawDiagram(text: string, dark: boolean, colours: Record<string, string>): Promise<Drawn> {
  if (text.length > MAX_DIAGRAM) return Promise.resolve({ why: "It is too long to draw." });
  const key = `${JSON.stringify([dark, colours])}\n${text}`;
  const had = kept.get(key);
  if (had) return had;
  const drawn = last.then(() => ask({ text, dark, colours }));
  last = drawn;
  kept.set(key, drawn);
  if (kept.size > KEPT) kept.delete(kept.keys().next().value as string);
  // What failed to load or took too long may work the next time it is shown; what Mermaid refused won't.
  drawn.then((d) => {
    if ("why" in d && (d.why === GONE || d.why === SLOW)) kept.delete(key);
  });
  return drawn;
}
