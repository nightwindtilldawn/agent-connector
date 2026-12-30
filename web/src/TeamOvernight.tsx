// The readiness check for leaving a run unattended (docs/team-overnight.md) on the Team page: would this run go on by
// itself until its policy ends, and if not, what stops it first? Read when the run is shown and when the owner asks
// again. What stops the run now, what comes at a known time and what couldn't be determined stay in view. The rest
// opens on request. Reading it changes nothing and allows nothing. Where a read fails over an earlier answer, the
// title says that it couldn't be read, and what is kept is said as what was read at its time, never as the state of now.
import { useEffect, useState } from "react";
import { api } from "./api.ts";
import { OVERNIGHT_UNREAD, type OvernightPanel, overnightRead, overnightRows, overnightShown } from "./team-overnight-view.ts";
import { clock } from "./team-view.ts";
import { Actions, Badge, Button, CardHelp, Disclosure, Notice, StatusItem, StatusList } from "./ui/index.ts";

export function TeamOvernight({ run, nameOf }: { run: string; nameOf: (session: string) => string }) {
  const [panel, setPanel] = useState<OvernightPanel>(OVERNIGHT_UNREAD);
  const { check, reading, error } = panel;
  const read = async (shown: () => boolean = () => true) => {
    const after = (event: Parameters<typeof overnightRead>[1]) => void (shown() && setPanel((now) => overnightRead(now, event)));
    after({ type: "asked" });
    try {
      const next = await api.teamOvernight(run);
      // Another run's check is never shown here, nor one that arrives after this panel is gone.
      after(next.run === run ? { type: "answered", check: next } : { type: "dropped" });
    } catch (e) {
      // What was read before stays, as what was read before: nothing of it is said of now (overnightShown).
      after({ type: "failed", message: (e as Error).message });
    }
  };
  // Read once for the run it is shown for. The owner asks again with the button: nothing is watched in between.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `read` is made anew at every render and reads `run` alone
  useEffect(() => {
    let shown = true;
    void read(() => shown);
    return () => {
      shown = false;
    };
  }, [run]);
  const told = overnightShown(panel, clock);
  const rows = check && overnightRows(check, nameOf, clock);
  const list = (of: NonNullable<typeof rows>["critical"]) => (
    <StatusList wrap>
      {of.map((r) => (
        <StatusItem key={r.key} tone={r.tone} label={r.label} value={r.value} note={r.note} />
      ))}
    </StatusList>
  );
  return (
    <div style={{ overflowWrap: "anywhere" }}>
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
      {error && <Notice tone="danger">{error}</Notice>}
      {told.kept && <Notice tone="warning">{told.kept}</Notice>}
      {rows && rows.critical.length > 0 && list(rows.critical)}
    </div>
  );
}
