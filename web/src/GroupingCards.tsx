import type { GroupRow } from "../../src/api-types.ts";
import { AGENTS } from "./api.ts";
import { Avatar, Badge, Disclosure, InfoHelp, RadioChoices, Select } from "./ui/index.ts";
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
        <span className="grouping-note">Current · </span>
        {from}
      </div>
      <div>
        <span className="grouping-note">{suggested ? "Suggested · " : "After · "}</span>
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
  sourceId,
  redirecting,
}: {
  view: View;
  row: GroupRow;
  tail?: string;
  source: string;
  name: (id: string) => string;
  options: { id: string; name: string }[];
  choice: string;
  choose: (id: string, redirecting?: boolean) => void;
  sourceId?: string;
  redirecting?: boolean;
}) {
  const { session, target, reason, evidence, alternatives, children } = row;
  const canPin = evidence.some((f) => f.kind === "claim");
  const suggested = target && options.some((o) => o.id === target);
  const selected = !!target && choice === target;
  const already = !!target && sourceId === target;
  const destinations = options.filter((o) => o.id !== target);
  const placed = choice && choice !== "automatic";
  const heading = target ? name(target) : reason === "ambiguous" ? "Ambiguous placement" : "Insufficient evidence";
  const title = (id: string) => view.tasks.find((t) => t.id === id)?.title || id;
  return (
    <article className="grouping-card ui-stack" aria-label={view.label(session)}>
      <GroupingSession view={view} session={session} tail={tail} />
      <div className="grouping-proposal">
        {already ? (
          <>
            <div className="grouping-line">
              <span className="grouping-note">Workstream</span>
              <Badge tone="success" icon>
                Already here
              </Badge>
            </div>
            <strong>{heading}</strong>
          </>
        ) : (
          <Placement from={source} to={heading} suggested />
        )}
        <Disclosure section chevron="end" className="grouping-reason" summary={target ? "Why here?" : "Why no suggestion?"}>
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
      </div>
      {canPin ? (
        <div className="placement-options">
          <div className="ui-topic">
            Placement<InfoHelp label="About placement">Automatic placement follows new work. A pin overrides automatic placement until cleared.</InfoHelp>
          </div>
          <RadioChoices
            label={"Placement for " + view.label(session)}
            value={redirecting || (placed && !selected) ? "other" : selected ? "here" : "auto"}
            options={[
              { value: "auto", label: "Keep automatic" },
              { value: "here", label: "Pin here", disabled: !suggested },
              { value: "other", label: "Pin elsewhere", disabled: !destinations.length },
            ]}
            onChoose={(v) => {
              if (v === "auto") choose("automatic");
              else if (v === "here" && target && suggested) choose(target);
              else if (v === "other" && !(placed && !selected)) choose("", true);
            }}
          />
          {(redirecting || (placed && !selected)) && (
            <Select label="Destination" value={placed ? choice : ""} onChange={(e) => choose(e.target.value, !e.target.value)}>
              <option value="">Choose a workstream…</option>
              {destinations.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.name}
                </option>
              ))}
            </Select>
          )}
          <span className="grouping-note">
            {redirecting
              ? "Choose a destination."
              : placed
                ? (selected ? "Pin here" : "Redirect to " + name(choice)) + " · Overrides future automatic placement until cleared."
                : choice === "automatic"
                  ? "Reviewed · Keep automatic"
                  : "Automatic · Unreviewed"}
          </span>
          {target && !suggested && <div className="grouping-note">Select this new workstream under Proposed workstreams to pin here.</div>}
          {children.length > 0 && <div className="grouping-note">{counted(children.length, "child session")} will follow a pin.</div>}
        </div>
      ) : (
        <div className="grouping-note">Review evidence alone can’t be used to pin a session. Independent reviews stay with their proposals.</div>
      )}
    </article>
  );
}
