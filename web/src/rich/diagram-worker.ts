// Draws one Mermaid diagram at a time, off the page's own thread and without a document. Mermaid 13 needs none: it turns
// text into the text of an SVG. The page shows that as a picture (Diagram.tsx), so nothing in it can run or load.
import mermaid from "mermaid";

export interface DiagramRequest {
  id: number;
  text: string;
  dark: boolean;
  /** The page's colours, as Mermaid names them. */
  colours: Record<string, string>;
}
export type DiagramAnswer = { id: number; svg: string; width: number; height: number; type: string } | { id: number; error: string };

self.onmessage = async ({ data }: MessageEvent<DiagramRequest>) => {
  let answer: DiagramAnswer;
  try {
    mermaid.initialize({ startOnLoad: false, securityLevel: "strict", theme: "base", darkMode: data.dark, themeVariables: data.colours });
    const drawn = await mermaid.render(`diagram-${data.id}`, data.text);
    answer = { id: data.id, svg: drawn.svg, width: drawn.width, height: drawn.height, type: drawn.diagramType };
  } catch (error) {
    answer = { id: data.id, error: error instanceof Error ? error.message : String(error) };
  }
  self.postMessage(answer);
};
