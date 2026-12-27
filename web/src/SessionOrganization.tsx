import { DetailRow } from "./PolicyRow.tsx";
// Session organization for one project (docs/adr/0008-session-organization.md): the setting, what waits for the owner,
// and what was placed lately, each with its undo. Project details and Team show the same panel. The engine decides
// everything; this only asks it, and says what it answered.
import { type ReactNode, useEffect, useState } from "react";
import type { Organization, OrganizationRequest, OrganizeMode, ProjectWorkSettings } from "../../src/api-types.ts";
import { api } from "./api.ts";
import { coverage, endedAs, ORGANIZE_SETTING, organizationSaid, organizeEffects, placedAs, WAITS, waitingGroups } from "./session-places.ts";
import { Actions, Badge, Button, Card, CardHelp, Confirm, Disclosure, Notice, Select } from "./ui/index.ts";
import { usePick } from "./TeamParts.tsx";
import { watchQuery } from "./watchQuery.ts";

/**
 * Shown with Team on, and only by an engine that keeps the setting. `keptAs`: a choice that isn't saved yet is the
 * window's and not this form's (`usePick`), so it is still there when the dialog the form stands in is opened again.
 * `disabled`: it can't be saved just now, since what is shown may be out of date or another change is under way.
 */
export function OrganizeSetting({
  project,
  settings,
  save,
  busy = false,
  disabled = false,
  keptAs,
}: {
  project: string;
  settings: ProjectWorkSettings | undefined;
  save: (organize: OrganizeMode) => void;
  busy?: boolean;
  disabled?: boolean;
  keptAs?: string;
}) {
  const saved = settings?.organize ?? "off";
  // Dropped when the setting changes elsewhere, so nothing is saved over unseen.
  const { value, choose } = usePick(saved, saved, null, keptAs);
  const next = value as OrganizeMode;
  if (typeof settings?.organize !== "string" || settings.team === "off") return null;
  return (
    <>
      <Select
        label="Session organization"
        value={next}
        help={next === saved ? ORGANIZE_SETTING[saved].says : undefined}
        onChange={(e) => choose(e.target.value)}
      >
        {(Object.keys(ORGANIZE_SETTING) as OrganizeMode[]).map((m) => (
          <option key={m} value={m}>
            {ORGANIZE_SETTING[m].label}
          </option>
        ))}
      </Select>
      {next !== saved && (
        <Notice
          tone={next === "off" ? "warning" : "info"}
          title={`Not changed yet · ${ORGANIZE_SETTING[saved].label} to ${ORGANIZE_SETTING[next].label}`}
          actions={
            <Actions>
              <Button variant="primary" busy={busy} disabled={disabled} subject={`${project}:${next}`} onClick={() => save(next)}>
                Change to {ORGANIZE_SETTING[next].label}
              </Button>
              <Button subject={`${project}:${saved}`} onClick={() => choose(saved)}>
                Keep {ORGANIZE_SETTING[saved].label}
              </Button>
            </Actions>
          }
        >
          {organizeEffects(next, settings.mode).map((line) => (
            <p key={line}>{line}</p>
          ))}
        </Notice>
      )}
    </>
  );
}

interface Shown {
  nameOf: (session: string) => string;
  /** Shows a session. */
  open: (session: string) => void;
}

export function SessionOrganization({ project, changes, ...shown }: Shown & { project: string; changes: EventTarget }) {
  const [now, show] = useState<Organization | null>(null);
  const [failed, fail] = useState(false);
  const deciding = useOrganizing(changes);
  useEffect(() => {
    show(null);
    return watchQuery(
      changes,
      (signal) => api.organization(project, signal),
      (answer) => {
        show(answer);
        fail(false);
      },
      () => fail(true),
    );
  }, [project, changes]);
  if (!now) return failed ? <Notice tone="warning">How sessions are organized couldn't be read. It is tried again at the next change.</Notice> : null;
  const counts = coverage(now);
  return (
    <>
      <DetailRow label="In workstreams" value={counts.placed + " of " + counts.sessions} />
      <DetailRow label="Placed automatically" value={counts.automatic} />
      {failed && <Notice tone="warning">Placements may be out of date. Waiting for a fresh reading.</Notice>}
      <OrganizationPanel key={project} now={now} {...deciding} {...shown} disabled={failed} compact />
    </>
  );
}

/** What the panel needs to send the owner's decisions. */
interface Deciding {
  busy: boolean;
  /** Nothing can be decided just now: what is shown may be out of date, or another change is under way. */
  disabled?: boolean;
  /** What the last decision couldn't do, as it is shown, or null. */
  said: ReactNode;
  decide: (request: OrganizationRequest) => unknown;
}

/**
 * The owner's decisions in Project details, one at a time, and what the last one couldn't do. Team has its own way for
 * all its changes, by data that is current (web/src/team-window.ts), and sends these by it.
 */
function useOrganizing(changes: EventTarget): Deciding {
  const [busy, setBusy] = useState(false);
  const [said, say] = useState("");
  const decide = async (request: OrganizationRequest) => {
    setBusy(true);
    say("");
    try {
      say(organizationSaid((await api.organize(request)).result));
    } catch (error) {
      say(error instanceof Error ? error.message : "It couldn't be done.");
    } finally {
      setBusy(false);
      changes.dispatchEvent(new Event("change"));
    }
  };
  return { busy, said: said ? <Notice tone="warning">{said}</Notice> : null, decide };
}

/** The same, for a page that reads the project's organization itself. */
export function OrganizationPanel({
  now,
  busy,
  disabled = false,
  said,
  decide,
  nameOf,
  open,
  part,
  compact,
}: Shown &
  Deciding & {
    now: Organization;
    /** Only what waits for the owner, or only what was placed. Left out: both. */
    compact?: boolean;
    part?: "waiting" | "placed";
  }) {
  const { project } = now;
  // Those that can be taken back one by one below. An older place can stand beyond them, and one that came from
  // elsewhere goes back there, which "Undo all" doesn't do.
  const undoable = now.recent.filter((c) => !c.ended).length;
  const groups = part === "placed" ? [] : waitingGroups(now);
  if (part === "waiting" ? !groups.length && !said : now.policy === "off" && !groups.length && !now.recent.length) return null;
  const name = (id: string, after = false) => now.workstreams.find((w) => w.id === id)?.name ?? `${after ? "an" : "An"} archived workstream`;
  const session = (key: string) => (
    <Button variant="quiet" size="sm" onClick={() => open(key)}>
      {nameOf(key)}
    </Button>
  );
  const has = coverage(now);
  // What a press on a decision is a press on, and what it sends, are the one request: it goes out as it was drawn or not
  // at all. No run is in it, since a place is the project's. `shown`: what the owner reads it to be about.
  const decides = (request: OrganizationRequest, shown: unknown = null) => ({
    busy,
    disabled,
    subject: JSON.stringify([request, shown]),
    onClick: () => void decide(request),
  });
  return (
    <div className="organized">
      {!compact && part !== "waiting" && (
        <p>
          {has.placed} of {has.sessions} sessions are in a workstream
          {has.automatic > 0 && <>, {has.automatic} of them placed automatically</>}.
        </p>
      )}
      {said}
      {groups.map((g) => {
        const ids = g.rows.map((r) => r.id);
        const shown = [g.workstream, g.name];
        return (
          <Card key={g.key} title={g.name} status={<Badge tone="warning">{g.workstream ? "Suggested place" : "New workstream"}</Badge>}>
            {g.purpose && <CardHelp>{g.purpose}</CardHelp>}
            <ul>
              {g.rows.map((r) => (
                <li key={r.id}>
                  {session(r.session)}
                  <small>
                    {r.why} {r.waits !== "suggest" && WAITS[r.waits]}
                  </small>
                </li>
              ))}
            </ul>
            <Actions>
              <Button variant="primary" size="sm" {...decides({ project, action: "approve", ids }, shown)}>
                {g.workstream ? "Place" : "Create and place"}
              </Button>
              <Button size="sm" {...decides({ project, action: "decline", ids }, shown)}>
                Decline
              </Button>
            </Actions>
          </Card>
        );
      })}
      {part !== "waiting" && now.recent.length > 0 && (
        <Disclosure
          className={compact ? "project-history" : undefined}
          chevron={compact ? "end" : "start"}
          summary={compact ? "Placement history" : "Placed automatically"}
          meta={compact ? now.recent.length + " records" : String(now.recent.length)}
        >
          <ul>
            {now.recent.map((c) => (
              <li key={c.id}>
                {session(c.session)}
                <small>
                  {c.from ? `${name(c.from)} → ${name(c.to, true)}` : name(c.to)}
                  {c.approved && " · you approved it"}
                  {c.ended ? ` · ${endedAs(c)}` : ` · ${placedAs(c.by)}`}
                </small>
                {!c.ended && (
                  <Button size="sm" {...decides({ project, action: "undo", ids: [c.id] })}>
                    Undo
                  </Button>
                )}
              </li>
            ))}
          </ul>
          {(now.standing > 1 || now.standing > undoable || now.recent.some((c) => !c.ended && c.from)) && (
            <Confirm
              label="Undo all"
              size="sm"
              disabled={busy || disabled}
              subject={`${project}:${now.revision}`}
              question="Every automatic place in this project is taken back, and none of these workstreams is given to those sessions again by itself. What you placed stays."
              onConfirm={() => decide({ project, action: "undo", ids: "all", revision: now.revision })}
            />
          )}
        </Disclosure>
      )}
    </div>
  );
}
