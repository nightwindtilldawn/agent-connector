// The readiness check for leaving a run unattended (docs/team-overnight.md) on the Team page: would this run go on by
// itself until its policy ends, and if not, what stops it first? Read when the run is shown and when the owner asks
// again. What stops the run now, what comes at a known time and what couldn't be determined stay in view. The rest
// opens on request. Reading it changes nothing and allows nothing.
import { useEffect, useState } from "react";
import { api } from "./api.ts";
import { overnightRows, overnightVerdict } from "./team-overnight-view.ts";
import { clock } from "./team-view.ts";
import { Actions, Badge, Button, CardHelp, Disclosure, Notice, StatusItem, StatusList } from "./ui/index.ts";

type Check = Awaited<ReturnType<typeof api.teamOvernight>>;

export function TeamOvernight({ run, nameOf }: { run: string; nameOf: (session: string) => string }) {
  const [check, setCheck] = useState<Check>();
  const [reading, setReading] = useState(false);
  const [error, setError] = useState("");
  const read = async (shown: () => boolean = () => true) => {
    setReading(true);
    setError("");
    try {
      const next = await api.teamOvernight(run);
      // Another run's check is never shown here, nor one that arrives after this panel is gone.
      if (shown() && next.run === run) setCheck(next);
    } catch (e) {
      if (shown()) setError((e as Error).message);
    } finally {
      if (shown()) setReading(false);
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
  const verdict = check && overnightVerdict(check);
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
      <Disclosure section summary="Before you leave" meta={verdict ? verdict.text : reading ? "Checking" : "Not checked"}>
        <CardHelp>
          Whether this run would go on by itself, and what would stop it first. It is a reading of this moment from the engine's own rules: it changes nothing,
          allows nothing and promises nothing. Every step is still decided when it is taken.
        </CardHelp>
        <Actions>
          <Button busy={reading} size="sm" subject="unattended check" onClick={() => read()}>
            Check again
          </Button>
          {check && verdict && (
            <Badge tone={verdict.tone} icon>
              {verdict.text} at {clock(check.at)}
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
      {rows && rows.critical.length > 0 && list(rows.critical)}
    </div>
  );
}
