// The readiness check for leaving a run unattended (docs/team-overnight.md) on the Team page: would this run go on by
// itself until its policy ends, and if not, what stops it first? Read when the run is shown, when the page learns that
// something it goes by changed, every half minute while it is open and the run goes on, and when the owner asks again:
// the title says when. What stops the run now, what comes at a known time and what couldn't be determined stay in view.
// The rest opens on request. Reading it changes nothing and allows nothing. Where a read fails over an earlier answer, the
// title says that it couldn't be read, and what is kept is said as what was read at its time, never as the state of now.
import { useEffect, useRef, useState } from "react";
import { api } from "./api.ts";
import { OVERNIGHT_UNREAD, type OvernightPanel, overnightFailure, overnightRead, overnightRows, overnightShown } from "./team-overnight-view.ts";
import { clock } from "./team-view.ts";
import { askAgain } from "./watchQuery.ts";
import { Actions, Badge, Button, CardHelp, Disclosure, Notice, StatusItem, StatusList } from "./ui/index.ts";

/** How often an open section is read again by itself while the run goes on. */
const REREAD = 30_000;

export function TeamOvernight({
  run,
  running,
  told: data,
  nameOf,
}: {
  run: string;
  /** The run goes on now: one that is paused or at its limit stands as it was read until the page is told otherwise. */
  running: boolean;
  /** What the page knows of the run that the check goes by: a change of it asks for another read. */
  told: string;
  nameOf: (session: string) => string;
}) {
  const [panel, setPanel] = useState<OvernightPanel>(OVERNIGHT_UNREAD);
  const { check, reading, error } = panel;
  // The latest that was asked. An answer to anything before it is out of date and is dropped.
  const asked = useRef(0);
  /** `own`: the owner asked, or nothing was read yet. A read by itself makes no button busy and waits for the owner's. */
  const read = async (own = true) => {
    if (!own && reading) return;
    const mine = ++asked.current;
    const after = (event: Parameters<typeof overnightRead>[1]) => void (mine === asked.current && setPanel((now) => overnightRead(now, event)));
    if (own) after({ type: "asked" });
    try {
      const next = await api.teamOvernight(run);
      // Another run's check is never shown here, nor one that arrives after this panel is gone.
      after(next.run === run ? { type: "answered", check: next } : { type: "dropped" });
    } catch (e) {
      // What was read before stays, as what was read before: nothing of it is said of now (overnightShown).
      after({ type: "failed", message: overnightFailure(e) });
    }
  };
  const latest = useRef(read);
  useEffect(() => {
    latest.current = read;
  });
  // Read for the run it is shown for, and again when the page learns that something the check goes by is otherwise.
  const first = useRef(true);
  // biome-ignore lint/correctness/useExhaustiveDependencies: only another run, or a change of what the page was told, asks for another read
  useEffect(() => {
    void latest.current(first.current);
    first.current = false;
  }, [run, data]);
  useEffect(
    () => () => {
      // Nothing that arrives after this panel is gone is taken. Drawn again, it asks anew.
      asked.current++;
      first.current = true;
    },
    [],
  );
  const box = useRef<HTMLDivElement>(null);
  // While the owner looks at it, what time alone changes is read as well: a wait that becomes due, a policy that ends.
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const details = box.current?.querySelector("details");
    if (!details) return;
    const toggled = () => setOpen(details.open);
    details.addEventListener("toggle", toggled);
    return () => details.removeEventListener("toggle", toggled);
  }, []);
  useEffect(() => {
    if (!open || !running) return;
    const timer = setInterval(() => void latest.current(false), REREAD);
    return () => clearInterval(timer);
  }, [open, running]);
  // One that failed is read again by itself, also while the section is closed.
  useEffect(() => (error ? askAgain(() => void latest.current(false)) : undefined), [error]);
  // The notice of a failed read goes with an answer, and "Try again" with it: the keyboard goes on from the section's heading.
  const failed = useRef(false);
  useEffect(() => {
    if (failed.current && !error && document.activeElement === document.body) box.current?.querySelector("summary")?.focus({ preventScroll: true });
    failed.current = !!error;
  }, [error]);
  const told = overnightShown(panel, clock);
  const rows = check && overnightRows(check, nameOf, clock, panel.stale);
  const list = (of: NonNullable<typeof rows>["critical"]) => (
    <StatusList wrap>
      {of.map((r) => (
        <StatusItem key={r.key} tone={r.tone} label={r.label} value={r.value} note={r.note} />
      ))}
    </StatusList>
  );
  return (
    <div ref={box} className="ui-stack" style={{ overflowWrap: "anywhere" }}>
      <Disclosure section summary="Before you leave" meta={told.meta}>
        <CardHelp>
          Whether this run would go on by itself, and what would stop it first. It is a reading of this moment from the engine's own rules: it changes nothing,
          allows nothing and promises nothing. Every step is still decided when it is taken.
        </CardHelp>
        <Actions>
          <Button busy={reading} size="sm" subject="unattended check" onClick={() => read()}>
            Check again
          </Button>
          {told.badge && (
            <Badge tone={told.badge.tone} icon={told.badge.tone !== "neutral"}>
              {told.badge.text}
            </Badge>
          )}
        </Actions>
        {rows && rows.later.length > 0 && (
          <Disclosure summary="Would stop it if it happens" meta={String(rows.later.length)}>
            {list(rows.later)}
          </Disclosure>
        )}
        {rows && rows.fine.length > 0 && (
          <Disclosure summary="Looked at" meta={String(rows.fine.length)}>
            {list(rows.fine)}
          </Disclosure>
        )}
      </Disclosure>
      {/* The failure, what is kept in spite of it, and the way out of it are one message, in view while the section is closed. */}
      {error && (
        <Notice
          tone="danger"
          title={reading ? "Checking again" : "This check couldn't be read"}
          actions={
            <Button busy={reading} size="sm" subject="unattended check" onClick={() => read()}>
              Try again
            </Button>
          }
        >
          {[error, told.kept].filter(Boolean).join(" ")}
        </Notice>
      )}
      {!open && told.at && <CardHelp>{told.at}</CardHelp>}
      {rows && rows.critical.length > 0 && list(rows.critical)}
    </div>
  );
}
