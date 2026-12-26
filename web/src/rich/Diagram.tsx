// A Mermaid block, drawn. It is a picture of what the worker answered (diagrams.ts), so nothing an agent writes in one
// runs or loads anything. Its source is one press away, and stands in for a diagram that can't be drawn, with the reason.
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Button, Dialog } from "../ui/index.ts";
import { type Drawn, drawDiagram } from "./diagrams.ts";
import { Figure } from "./Figure.tsx";
import { grew } from "./grew.ts";
import { useDark } from "./theme.ts";

/** Mermaid's names for its colours, and the page's colour roles they take. */
const COLOURS: Record<string, string> = {
  background: "--color-bg-surface",
  primaryColor: "--color-info-bg",
  primaryBorderColor: "--color-accent-fill",
  primaryTextColor: "--color-fg-primary",
  secondaryColor: "--color-bg-inset",
  secondaryBorderColor: "--color-border-control",
  secondaryTextColor: "--color-fg-primary",
  tertiaryColor: "--color-bg-sidebar",
  tertiaryBorderColor: "--color-border-subtle",
  tertiaryTextColor: "--color-fg-primary",
  lineColor: "--color-fg-muted",
  textColor: "--color-fg-primary",
  titleColor: "--color-fg-primary",
  edgeLabelBackground: "--color-bg-surface",
  noteBkgColor: "--color-warning-bg",
  noteBorderColor: "--color-warning-fg",
  noteTextColor: "--color-fg-primary",
};

function pageColours(at: Element): Record<string, string> {
  const style = getComputedStyle(at);
  return Object.fromEntries(Object.entries(COLOURS).map(([name, role]) => [name, style.getPropertyValue(role).trim()]));
}

/** "flowchart-v2" as a reader says it. */
const kindOf = (type: string) => {
  const words = type
    .replace(/-(v\d+|beta)$/i, "")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/[-_]/g, " ")
    .toLowerCase();
  return `${words.charAt(0).toUpperCase()}${words.slice(1)}${/diagram|chart|graph|map|journey|timeline|kanban/.test(words) ? "" : " diagram"}`;
};

export function Diagram({ text, about, code }: { text: string; about?: string | null; code: ReactNode }) {
  const dark = useDark();
  const place = useRef<HTMLDivElement>(null);
  const refused = useRef<HTMLDivElement>(null);
  const [drawn, setDrawn] = useState<Drawn | null>(null);
  const [source, setSource] = useState(false);
  const [large, setLarge] = useState(false);
  useEffect(() => {
    if (!place.current) return;
    let gone = false;
    drawDiagram(text, dark, pageColours(place.current)).then((d) => {
      if (!gone) setDrawn(d);
    });
    return () => {
      gone = true;
    };
  }, [text, dark]);
  // Its size comes with the first drawing; another theme only changes its colours.
  const first = drawn !== null;
  useLayoutEffect(() => {
    if (first) grew(place.current ?? refused.current);
  }, [first]);
  if (drawn && "why" in drawn)
    return (
      <Figure name="Diagram" about={about} copy={text} note={`This diagram couldn't be drawn. ${drawn.why.split("\n")[0].slice(0, 200).replaceAll("`", "'")}`}>
        <div ref={refused}>{code}</div>
      </Figure>
    );
  const name = drawn ? kindOf(drawn.type) : "Diagram";
  const picture = drawn && (
    <img
      src={drawn.picture}
      width={Math.ceil(drawn.width)}
      height={Math.ceil(drawn.height)}
      // Smaller than this its words can't be read: it is scrolled sideways instead.
      style={{ minWidth: Math.ceil(drawn.width * 0.6) }}
      alt={`${name}. Show code has what it was drawn from.`}
    />
  );
  return (
    <Figure
      name={name}
      about={about}
      copy={text}
      actions={
        <>
          <Button size="sm" variant="quiet" aria-pressed={source} onClick={() => setSource(!source)}>
            {source ? "Show diagram" : "Show code"}
          </Button>
          {drawn && (
            <Button size="sm" variant="quiet" aria-haspopup="dialog" onClick={() => setLarge(true)}>
              Open larger
            </Button>
          )}
        </>
      }
    >
      <div ref={place} className="rich-diagram" hidden={source}>
        {picture ?? <span className="rich-wait">Drawing the diagram…</span>}
      </div>
      {source && code}
      <Dialog open={large} title={name} wide onClose={() => setLarge(false)}>
        <div className="rich-diagram rich-diagram--large">{picture}</div>
      </Dialog>
    </Figure>
  );
}
