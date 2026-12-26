// The strip over the Team room's composer: what the leader was last seen doing, and who has work from the team
// (docs/team.md, "What the leader is doing and who has work"). Two lines that change in place, there with a run open
// and without one. Every word is worked out in web/src/team-activity.ts, from what the page already read. Only the
// ages change by themselves, by the page's one clock, and no change here is announced: a line that ticks would never
// let a screen reader finish. What waits for the owner has its card in the overview, and a button here that goes to it.
import { Fragment, type ReactNode } from "react";
import { MarkdownLine } from "./markdown.tsx";
import type { TeamPageData } from "./team-contract.ts";
import { activityLine, assignments } from "./team-activity.ts";
import { useNow } from "./team-clock.ts";
import { type SentMessage, sentIn } from "./team-room.ts";
import { type Need, runOpen } from "./team-view.ts";
import { NameOf, PressButton, PressIcon } from "./TeamParts.tsx";
import { Badge, ChevronDownIcon, ChevronRightIcon, Disclosure, OpenIcon, StatusDot } from "./ui/index.ts";

/** Tasks that are listed before the rest is a press away. */
const SHOWN = 4;

/** What is known, one after another on a line. The dots are text, so it reads the same copied or read aloud. */
const Told = ({ parts }: { parts: Record<string, ReactNode> }) =>
  Object.entries(parts)
    .filter(([, part]) => part)
    .map(([name, part], i) => (
      <Fragment key={name}>
        {i > 0 && "\u00a0· "}
        {part}
      </Fragment>
    ));

export function TeamNow({
  data,
  sent,
  stream = null,
  session = null,
  current,
  fixed,
  list,
  narrow,
  short = false,
  whole = false,
  onWhole,
  openSession,
  seePlan,
  seeNeed,
  seeTask,
  seeTasks,
}: {
  data: TeamPageData;
  /** Everything the owner sent from the room, to say whose activity this is. */
  sent: readonly SentMessage[];
  /** The conversation that is shown: a workstream's, one session's part, or with neither all of it. */
  stream?: string | null;
  session?: string | null;
  /** Whether what the page shows is current: else nothing is said of what a session does now. */
  current: boolean;
  /** The time it is in made-up data. */
  fixed?: number;
  /** Whether the run's tasks are listed here, and unfolded: not beside the page that is all of them. */
  list: "open" | "folded" | "none";
  /** The conversation stands alone in a narrow room: a button there is its icon, with its name. */
  narrow: boolean;
  /** The room is short: the strip is one line, and a press shows the whole of it (`whole`, which the page keeps). */
  short?: boolean;
  whole?: boolean;
  onWhole?: (whole: boolean) => void;
  openSession?: (session: string) => void;
  seePlan: () => void;
  /** Goes to the card of what waits for the owner. */
  seeNeed: (need: Need) => void;
  seeTask: (task: string) => void;
  seeTasks: () => void;
}) {
  const now = useNow(fixed);
  const here = sentIn(sent, stream, session);
  const doing = activityLine(data, here, now, current, stream, sent);
  const work = assignments(data, here);
  const { decision, open } = work;
  // Nobody leads and no run is open: the header says both, and there is nobody to say more of.
  if (!doing && !decision && !runOpen(data)) return null;
  const label = "What the leader is doing and who has work";
  const decide = decision && (
    <PressButton
      size="sm"
      variant={decision.plan ? "secondary" : "quiet"}
      subject={decision.need.id}
      onPress={() => (decision.plan ? seePlan() : seeNeed(decision.need))}
    >
      {decision.plan ? "Review the plan" : "See it"}
    </PressButton>
  );
  // Always the last of the section, under the same key: a press on it changes what stands before it, and the keyboard
  // stays on it.
  const opens = short && (
    <PressIcon
      key="opens"
      size="sm"
      className="team-now-opens"
      label={whole ? "Show one line of it" : "Show all of it"}
      icon={whole ? <ChevronDownIcon /> : <ChevronRightIcon />}
      aria-expanded={whole}
      subject={whole ? "now-less" : "now-more"}
      onPress={() => onWhole?.(!whole)}
    />
  );
  // One line, with the same words: how the leader stands and what waits for the owner first, since the end may be cut,
  // and whose message the activity belongs to before the activity itself.
  if (short && !whole) {
    const waits = decision && (decision.plan ? work.says : `Needs you: ${decision.text}`);
    return (
      <section className="team-now team-now--line" aria-label={label}>
        <StatusDot tone={decision ? "warning" : (doing?.tone ?? "info")} />
        {doing && (
          <b className="team-now-who">
            <NameOf data={data} session={doing.session} />
          </b>
        )}
        <p className="team-now-text">
          {[doing?.state, waits, doing?.brief, ...(doing?.seen ?? []), !waits && `${work.run}, ${work.says}`].filter(Boolean).join("\u00a0· ")}
        </p>
        {decide}
        {opens}
      </section>
    );
  }
  return (
    <section className="team-now" aria-label={label}>
      {doing && (
        <div className="team-now-row">
          <StatusDot tone={doing.tone} />
          <p className="team-now-text">
            <Told
              parts={{
                who: (
                  <b className="team-now-who">
                    <NameOf data={data} session={doing.session} />
                  </b>
                ),
                state: doing.state,
                seen: doing.seen.join("\u00a0· "),
                about: <span className="team-now-about">{doing.about}</span>,
              }}
            />
          </p>
          {openSession && narrow && (
            <PressIcon
              size="sm"
              label="Open its conversation"
              icon={<OpenIcon />}
              subject={`open:${doing.session}`}
              onPress={() => openSession(doing.session)}
            />
          )}
          {openSession && !narrow && (
            <PressButton size="sm" variant="quiet" icon={<OpenIcon />} subject={`open:${doing.session}`} onPress={() => openSession(doing.session)}>
              Open its conversation
            </PressButton>
          )}
        </div>
      )}
      <div className="team-now-row">
        <StatusDot tone={decision ? "warning" : work.run === "No Team run" ? "off" : "info"} />
        <p className="team-now-text">
          <Told
            parts={{
              run: <b>{work.run}</b>,
              says: work.says,
              why: work.why,
              // A plan that waits is what the line says already.
              need: decision && !decision.plan && (
                <span className="team-now-need">
                  Needs you: {decision.text}
                  {decision.of > 1 ? `, and ${decision.of - 1} more` : ""}
                </span>
              ),
            }}
          />
        </p>
        {decide}
      </div>
      {open.length > 0 && list !== "none" && (
        <Disclosure summary="Who has what" meta={open.length === 1 ? "1 task not finished" : `${open.length} tasks not finished`} open={list === "open"}>
          <ul className="team-now-tasks">
            {open.slice(0, SHOWN).map((a) => (
              <li key={a.task}>
                <span className="team-now-who">{a.session ? <NameOf data={data} session={a.session} /> : "Nobody named"}</span>
                <Badge tone={a.tone}>{a.state}</Badge>
                <PressButton size="sm" variant="quiet" className="team-now-title" title={a.title} subject={a.task} onPress={() => seeTask(a.task)}>
                  <span>{a.title}</span>
                </PressButton>
                {a.said && a.session && (
                  <span className="team-meta">
                    Its reason, in its own words:{" "}
                    <q className="team-now-said">
                      <MarkdownLine text={a.said} />
                    </q>
                  </span>
                )}
                {a.why && <span className="team-meta">{a.why}</span>}
              </li>
            ))}
          </ul>
          {open.length > SHOWN && (
            <PressButton size="sm" variant="quiet" subject="tasks" onPress={seeTasks}>
              Show all of them in Tasks and rubrics
            </PressButton>
          )}
        </Disclosure>
      )}
      {opens}
    </section>
  );
}
