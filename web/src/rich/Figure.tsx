// The frame a diagram and a chart share: what it is, its actions and Copy above; the picture; a note where one is needed.
import type { ReactNode } from "react";
import { CopyButton } from "./CopyButton.tsx";

export function Figure({ name, copy, actions, note, children }: { name: string; copy: string; actions?: ReactNode; note?: string; children: ReactNode }) {
  return (
    <figure className="rich-figure">
      <figcaption className="rich-figure-head">
        <span className="rich-figure-name">{name}</span>
        <span className="rich-figure-actions">
          {actions}
          <CopyButton text={copy} label="Copy" />
        </span>
      </figcaption>
      {note && <p className="rich-figure-note">{note}</p>}
      {children}
    </figure>
  );
}
