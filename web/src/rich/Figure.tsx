// The frame a diagram and a chart share: what it is, its actions and Copy above; the picture; a note where one is needed.
import type { ReactNode } from "react";
import { CopyButton } from "./CopyButton.tsx";

interface Props {
  name: string;
  /** What stands after the block's language on its first line. */
  about?: string | null;
  copy: string;
  actions?: ReactNode;
  note?: string;
  children: ReactNode;
}

export function Figure({ name, about, copy, actions, note, children }: Props) {
  return (
    <figure className="rich-figure">
      <figcaption className="rich-figure-head">
        <span>
          <span className="rich-figure-name">{name}</span>
          {about && ` ${about}`}
        </span>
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
