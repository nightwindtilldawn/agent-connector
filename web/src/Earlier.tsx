import { useEffect, useState } from "react";
import type { EarlierDecision, EarlierDecisions } from "../../src/api-types.ts";
import { api } from "./api.ts";
import type { Organization } from "./organization.ts";
import { Button, Card, CardSection, Confirm, Disclosure, Footnote, Notice } from "./ui/index.ts";

const decisions = {
  close: ["Close proposal", "Mark this old proposal expired? Its record stays here. You can place the session separately in the Workbench."],
  detach: ["Detach association", "End this old association? Grouping suggestions for this session stay suppressed until you lift the suppression."],
  reset: [
    "Lift suppression",
    "Allow grouping suggestions for this session again where this earlier registration blocked them? Other protections stay in place.",
  ],
};
// The old publication stored an array of encoded identity tuples. One illegible
// entry must never keep the rest of the owner's decisions from opening.
function audience(raw: string) {
  try {
    return (
      (JSON.parse(raw) as string[])
        .map((tuple) => {
          const [session, integration, provider] = JSON.parse(tuple);
          return [session, integration, provider].join(" · ");
        })
        .join(", ") || "None"
    );
  } catch {
    return raw;
  }
}
const scope = (item: { project: string; generation: number | null }) => item.project + (item.generation === null ? "" : " · Registration " + item.generation);

export function Earlier({ org, revision, busy, writable }: { org: Organization; revision: number; busy: boolean; writable: boolean }) {
  const [history, show] = useState<EarlierDecisions>();
  const [problem, report] = useState("");
  const [limit, more] = useState(25);
  useEffect(() => {
    const controller = new AbortController();
    api.earlierDecisions(controller.signal).then(
      (data) => {
        if (controller.signal.aborted) return;
        if (data.revision === revision) show(data);
        else {
          report("The grouping changed. Reopen to read the latest history.");
          void org.refresh();
        }
      },
      () => {
        if (!controller.signal.aborted) report("Couldn’t read the history. Reopen to try again.");
      },
    );
    return () => controller.abort();
  }, [revision, org]);

  function action(receipt: string, decision: EarlierDecision) {
    const [label, question] = decisions[decision];
    return (
      <Confirm
        size="sm"
        subject={JSON.stringify([revision, receipt, decision])}
        label={label}
        question={question}
        disabled={!writable || busy}
        onConfirm={async () => {
          report("");
          try {
            const request = { action: "resolve-earlier" as const, receipt, decision };
            const { fingerprint } = await org.change({ ...request, preview: true }, revision);
            if (!fingerprint) throw new Error("Couldn’t verify this decision. Reopen the history.");
            await org.change({ ...request, fingerprint }, revision);
          } catch (error) {
            report(error instanceof Error ? error.message : "Couldn’t save this decision.");
            await org.refresh();
          }
        }}
      />
    );
  }
  return (
    <section className="earlierDecisions">
      <Footnote intro>
        These records come from the retired initiative system. Closing or detaching one leaves current placements, access and Team settings unchanged.
      </Footnote>
      {!writable && <Notice>To change these records, use the shared grouping in the Workbench.</Notice>}
      {problem && <Notice tone="danger">{problem}</Notice>}
      {!history && !problem && <p role="status">Reading history…</p>}
      {history && (
        <>
          {history.items.slice(0, limit).map((item) => {
            const attached = item.association === "associated";
            const reset = item.suppressed === 1 && (item.proposal === "declined" || (item.association && !attached));
            return (
              <Card key={item.receipt} title={item.label ?? item.name ?? "Earlier request"}>
                <CardSection>
                  <div>{scope(item)}</div>
                  {item.session && (
                    <div>
                      {item.session} · {item.provider}
                    </div>
                  )}
                  {item.proposal && <div>Proposal · {item.proposal}</div>}
                  {item.association && (
                    <div>
                      Association · {item.association} · {item.origin}
                    </div>
                  )}
                  {item.suppressed === 1 && <div>Grouping suggestions suppressed</div>}
                  <Disclosure summary="Record details">
                    <div>Receipt · {item.receipt}</div>
                    <div>
                      Originally {item.outcome} · {new Date(item.at).toLocaleString()}
                    </div>
                    {item.expires !== null && <div>Original expiry · {new Date(item.expires).toLocaleString()}</div>}
                    {item.stream && (
                      <div>
                        Workstream · {item.name} · {item.stream}
                      </div>
                    )}
                  </Disclosure>
                  {item.proposal === "pending" && action(item.receipt, "close")}
                  {attached && action(item.receipt, "detach")}
                  {reset && action(item.receipt, "reset")}
                </CardSection>
              </Card>
            );
          })}
          {history.items.length > limit && <Button onClick={() => more(limit + 25)}>Show more records</Button>}
          <Disclosure summary="Earlier settings and protections">
            {history.policies.map((p) => (
              <p key={p.project}>
                {scope(p)} · {p.mode} · Revision {p.policy}
              </p>
            ))}
            {history.publications.map((p) => (
              <p key={p.revision}>
                {scope(p)} · {p.spelling} · {p.stream} · Shared at revision {p.revision}
                {p.ended !== null && " · Ended at " + p.ended}
                <br />
                Recorded audience · {audience(p.audience)}
              </p>
            ))}
            {history.suppressions.map((s) => (
              <p key={JSON.stringify([s.project, s.generation, s.session])}>
                {scope(s)} · {s.session} · {s.suppressed ? "Suppressed" : "Lifted"} · Revision {s.revision}
              </p>
            ))}
          </Disclosure>
        </>
      )}
    </section>
  );
}
