// What the parts of the Team page share: what each is given, how a session is named, and how an agent's words are shown.
import type { ReactNode } from "react";
import { AgentLogo } from "./AgentLogo.tsx";
import type { TeamAction, TeamPageData } from "./team-contract.ts";
import { sessionName, sessionOf } from "./team-view.ts";

export type Shared = {
  data: TeamPageData;
  /** Sends one change under the id of its control, and resolves true when the engine made it. */
  send: (id: string, action: TeamAction) => Promise<boolean>;
  /** One change at a time: the control sending is busy, and every other one waits. */
  control: (id: string) => { busy: boolean; disabled: boolean };
  /** Why that control's last change wasn't made, or nothing. */
  outcome: (id: string) => ReactNode;
};

/** An agent's own words: inert text, with who wrote it. Never rendered as markup, and nothing is decided from it. */
export function Said({ by, children }: { by: string; children: string }) {
  return (
    <figure className="team-said">
      <figcaption>{by} wrote</figcaption>
      <blockquote>{children}</blockquote>
    </figure>
  );
}

export function Who({ data, session }: { data: TeamPageData; session: string | null }) {
  const s = sessionOf(data, session);
  return (
    <span className="team-who">
      {s && <AgentLogo agent={s.agent} size={14} />}
      {sessionName(data, session)}
    </span>
  );
}
