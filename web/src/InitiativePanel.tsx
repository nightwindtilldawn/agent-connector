import { useState } from "react";
import type { InitiativeView, InitiativeReply, InitiativeRequest, WorkstreamsSnapshot } from "../../src/api-types.ts";
import { api } from "./api.ts";

const labels = { detach: "Detach session", reset: "Allow fresh proposals and joins", revalidate: "Verify continuity" };
const actions = {
  detach: "Remove only this association. Keep the workstream and its history. Automatic participation stays blocked.",
  reset: "Allow new requests under the current policy. This will not restore an old placement.",
  revalidate: "Check the original session again and show this association only if it still qualifies.",
};
type Preview = Exclude<InitiativeReply, { state: string }>;
type Row = InitiativeView["items"][number];
const live = (r: Row) => r.state === "pending" || r.state === "associated";
export function InitiativePanel({
  view,
  streams,
  refresh,
  say,
}: {
  say: (notice: string) => void;
  view: InitiativeView;
  streams: WorkstreamsSnapshot["workstreams"];
  refresh: () => Promise<void>;
}) {
  const [pending, setPending] = useState(false);
  const [preview, show] = useState<{ receipt: string; revision: number; response: Preview } | null>(null);
  const active = view.items.filter(live);
  const history = view.items.filter((r) => !live(r));
  async function run(r: Row, action: InitiativeRequest) {
    if (pending) return;
    setPending(true);
    say("");
    show(null);
    try {
      const response = await api.initiative(action);
      if ("token" in response) show({ receipt: r.receipt, revision: view.revision, response });
      else {
        say("Decision recorded · " + response.state);
        await refresh();
      }
    } catch {
      say("The decision could not be verified. Check the refreshed state before trying again.");
      await refresh();
    } finally {
      setPending(false);
    }
  }
  function item(r: Row) {
    const receipt = r.receipt;
    const p = preview?.receipt === receipt && preview.revision === view.revision ? preview.response : null;
    const expected = view.revision;
    const review = (action: "preview" | keyof typeof labels, redirect?: string) =>
      void run(r, action === "preview" ? { action, expected, receipt, redirect } : { action, expected, receipt });
    const state =
      r.state === "associated"
        ? view.associations.some((a) => a.session === r.session && a.stream === r.stream)
          ? "Associated"
          : "Hidden pending verification or current work"
        : r.state;
    return (
      <section className="suggestRow" key={receipt}>
        <strong>
          {r.name} · {state}
        </strong>
        <p>
          {r.provider} · {r.session}
          <br />
          {r.project}
        </p>
        <small>
          {r.origin === "owner" ? "Owner-approved proposal" : r.origin === "join" ? "Automatic self-join" : "Session proposal"}
          {r.suppressed ? " · Automatic participation blocked" : ""}
        </small>
        {r.state === "pending" && (
          <>
            <p>Expires by {new Date(r.expires!).toLocaleString()} or when the original connection loses eligibility.</p>
            <button className="wb-btn outline" type="button" onClick={() => review("preview")}>
              Review proposal
            </button>
            <label>
              Preview another destination
              <select value="" onChange={(e) => review("preview", e.target.value)}>
                <option disabled value="">
                  Choose an active workstream
                </option>
                {streams
                  .filter((w) => w.project === r.project && w.state === "active" && w.id !== r.stream)
                  .map((w) => (
                    <option key={w.id} value={w.id}>
                      {w.name} · {w.id}
                    </option>
                  ))}
              </select>
            </label>
          </>
        )}
        {r.state === "associated" && (
          <>
            <button type="button" className="wb-btn outline" onClick={() => review("detach")}>
              Preview detach
            </button>
            {r.gap && (
              <button type="button" className="wb-btn outline" onClick={() => review("revalidate")}>
                Review continuity
              </button>
            )}
          </>
        )}
        {r.suppressed && (r.state === "declined" || r.origin !== "proposal") && (
          <button type="button" className="wb-btn outline" onClick={() => review("reset")}>
            Review suppression
          </button>
        )}
        {p &&
          (p.action === "preview" ? (
            <>
              <h4>
                {p.stream ? "Associate with" : "Create and associate with"} {p.name}
              </h4>
              <p>
                {p.evidence} · {p.requested} {p.stream && "→ " + p.stream}
              </p>
              {p.destinationWarning && <p>{p.destinationWarning}</p>}
              <p>{p.unchanged}</p>
              <p>Either decision closes other proposals from this session. Declining also blocks automatic participation until you reset it.</p>
              {p.conflicts?.map((s) => (
                <p key={s}>{s}</p>
              ))}
              <button type="button" className="wb-btn primary" disabled={!!p.conflicts?.length} onClick={() => run(r, { action: "approve", token: p.token })}>
                {p.stream ? "Approve association" : "Approve creation and association"}
              </button>
              <button type="button" className="wb-btn outline" onClick={() => run(r, { action: "decline", token: p.token })}>
                Decline and block
              </button>
            </>
          ) : (
            <>
              <p>{actions[p.action]}</p>
              <button type="button" className="wb-btn outline" onClick={() => run(r, { action: "confirm", token: p.token })}>
                {labels[p.action]}
              </button>
            </>
          ))}
        <details>
          <summary>Receipt</summary>
          {r.receipt}
        </details>
      </section>
    );
  }
  return (
    <fieldset disabled={pending} className="suggestions orgForm">
      <legend>Session organization only</legend>
      <p>Closing or restarting the original connection can end eligibility. Tasks, messages and permissions stay unchanged.</p>
      <p role="status">{pending ? "Checking…" : preview && preview.revision !== view.revision ? "The grouping changed. Preview again." : ""}</p>
      {active.map(item)}
      {!!history.length && (
        <details>
          <summary>History · {history.length}</summary>
          {history.map(item)}
        </details>
      )}
    </fieldset>
  );
}
