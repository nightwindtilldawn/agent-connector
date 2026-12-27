import type { GroupRow } from "../../src/api-types.ts";
import { AGENTS } from "./api.ts";
import { Avatar, Button, CheckIcon, Disclosure, PinIcon, Select } from "./ui/index.ts";
import type { workspace } from "./workspace.ts";
import { counted } from "./words.ts";

type View = ReturnType<typeof workspace>;

export function GroupingSession({ view, session, tail }: { view: View; session: string; tail?: string }) {
  const agent = view.personFor(session)?.agent ?? session.split(":")[0];
  return (
    <div className="grouping-session">
      <Avatar agent={agent} />
      <div>
        <h3 title={session}>
          {view.titleOf(session)}
          {tail && !view.titleOf(session).includes(tail) && " · " + tail}
          {view.archiveOwner.has(session) && " · Archived"}
        </h3>
        <span className="grouping-note">{AGENTS[agent]?.name ?? agent} · Historical session</span>
      </div>
    </div>
  );
}

export function Placement({ from, to, suggested = false }: { from: string; to: string; suggested?: boolean }) {
  return (
    <div className="grouping-path">
      <div>
        <span className="ui-visually-hidden">From </span>
        {from}
      </div>
      <div>
        <span className="ui-visually-hidden">{suggested ? "Suggested placement " : "To "}</span>
        {to}
      </div>
    </div>
  );
}

const reasons = {
  cluster: "Related tasks with shared title terms suggest a new workstream. The tasks stay where they are.",
  related: "Tasks linked to this session’s work point to this workstream.",
  ambiguous: "The evidence points to more than one workstream. No destination is selected automatically.",
  insufficient: "The available history doesn’t establish a single destination.",
};

export function GroupingCard({
  view,
  row,
  tail,
  source,
  name,
  options,
  choice,
  choose,
  pin,
}: {
  view: View;
  row: GroupRow;
  tail?: string;
  source: string;
  name: (id: string) => string;
  options: { id: string; name: string }[];
  choice: string;
  choose: (id: string) => void;
  pin: (id: string) => void;
}) {
  const { session, target, reason, evidence, alternatives, children } = row;
  const canPin = evidence.some((f) => f.kind === "claim");
  const suggested = target && options.some((o) => o.id === target);
  const selected = choice === target;
  const placed = choice && choice !== "automatic";
  const heading = target ? name(target) : reason === "ambiguous" ? "Ambiguous placement" : "Insufficient evidence";
  const title = (id: string) => view.tasks.find((t) => t.id === id)?.title || id;
  return (
    <article className="grouping-card ui-stack" aria-label={view.label(session)}>
      <GroupingSession view={view} session={session} tail={tail} />
      <div className="grouping-line">
        <Placement from={source} to={heading} suggested />
        {canPin && target && suggested && (
          <Button
            wrap
            className="grouping-pin"
            icon={selected ? <CheckIcon /> : <PinIcon />}
            disabled={selected}
            subject={JSON.stringify([session, target, name(target)])}
            onClick={() => pin(target)}
          >
            {selected ? "Selected" : "Pin here"}
          </Button>
        )}
      </div>
      {target && !suggested && <div className="grouping-note">Select this new workstream under Proposed workstreams to pin here.</div>}
      {canPin && children.length > 0 && <div className="grouping-note">{counted(children.length, "child session")} will follow a pin.</div>}
      <Disclosure section className="grouping-reason" summary={target ? "Why this workstream?" : "Why no suggestion?"}>
        {reason !== "direct" && <div>{reasons[reason]}</div>}
        {evidence.map((f) => (
          <div key={f.review ?? f.claim}>
            This session {f.kind === "claim" ? "held" : "reviewed"} “{title(f.task)}”{reason === "direct" && f.kind === "claim" ? " in this workstream" : ""}.
            {f.accepted && " Its proposal was accepted at revision " + f.accepted + "."}
          </div>
        ))}
        {alternatives.some((k) => k !== target) && (
          <div>
            Alternatives ·{" "}
            {alternatives
              .filter((k) => k !== target)
              .map(name)
              .join(", ")}
          </div>
        )}
        {children.map((id) => (
          <div key={id}>Follows · {view.label(id)}</div>
        ))}
        <Disclosure section summary="Technical evidence" meta={evidence.length}>
          <div className="grouping-evidence">
            <div>Session · {session}</div>
            {evidence.map((f) => (
              <div key={f.review ?? f.claim}>
                <div>Task · {f.task}</div>
                <div>
                  {f.kind === "claim" ? "Held" : "Reviewed"} · revision {f.revision} · claim {f.claim}
                </div>
                {f.proposal && (
                  <div>
                    Proposal · {f.proposal} · revision {f.proposalRevision}
                  </div>
                )}
                {f.review && <div>Review · {f.review}</div>}
                {f.accepted && <div>Accepted at revision {f.accepted}</div>}
              </div>
            ))}
          </div>
        </Disclosure>
      </Disclosure>
      {canPin ? (
        <Select
          label="Placement"
          aria-label={"Placement for " + view.label(session)}
          value={choice}
          onChange={(e) => choose(e.target.value)}
          help={
            placed
              ? (target && !selected ? "Redirect to " : "Pin to ") + name(choice) + ". This overrides automatic placement until cleared."
              : "No pin. New work can change the placement."
          }
        >
          <option value="">Keep automatic · Unreviewed</option>
          <option value="automatic">Keep automatic · Reviewed</option>
          {options.map((o) => (
            <option key={o.id} value={o.id}>
              Pin to {o.name}
              {o.id === target ? " (suggested)" : ""}
            </option>
          ))}
        </Select>
      ) : (
        <div className="grouping-note">Review evidence alone can’t be used to pin a session. Independent reviews stay with their proposals.</div>
      )}
    </article>
  );
}
