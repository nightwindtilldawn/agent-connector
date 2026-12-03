import { useCallback, useEffect, useState, type FormEvent } from "react";
import type { MessagingPolicy } from "../../src/messaging/workbench-types.ts";
import { messaging } from "./api.ts";

type Controls = {
  policy: MessagingPolicy;
  bounds: Record<Exclude<keyof MessagingPolicy, "schema" | "enabled" | "firstContactApproval">, { min: number; max: number }>;
};
const labels: Record<keyof Controls["bounds"], string> = {
  exchangeBudget: "Agent sends per exchange",
  sendsPerMinute: "Sends per session per minute",
  heldExpiryMs: "Approval timeout (minutes)",
  contentRetentionDays: "Keep content (days)",
  metadataRetentionDays: "Keep metadata (days)",
  maxChars: "Characters per message",
};
const read = async () => {
  const [controls, projects, pairs, access, cleanup] = await Promise.all([
    messaging.get<Controls>("policy"),
    messaging.get<{ registered: Array<{ root: string; display: string }>; directions: Array<{ from: string; to: string; replies: boolean }> }>("projects"),
    messaging.get<{ pairs: Array<{ a: string; b: string }> }>("pairs"),
    messaging.get<{ revocations: Array<{ subject: { kind: "session"; agent: string; sessionId: string } | { kind: "integration"; integration: string } }> }>(
      "access",
    ),
    messaging.get<{ pending: number }>("cleanup"),
  ]);
  return { ...controls, ...projects, ...pairs, ...access, ...cleanup };
};

export function MessagingSettings() {
  const [data, setData] = useState<Awaited<ReturnType<typeof read>> | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [confirm, setConfirm] = useState("");
  const load = useCallback(async () => setData(await read()), []);
  useEffect(() => {
    load().catch((e) => setNotice(e.message));
  }, [load]);
  const act = async (route: string, body: unknown, success: string) => {
    setBusy(true);
    setNotice("");
    try {
      const result = await messaging.post<{ pending?: number; cleared?: number }>(route, body);
      setConfirm("");
      setNotice(
        result.pending === undefined
          ? success
          : (result.cleared === undefined ? "" : result.cleared + " journal copies cleared. ") + result.pending + " local channel cleanups pending.",
      );
      await load();
    } catch (e) {
      setNotice((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const form = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    return Object.fromEntries(new FormData(e.currentTarget)) as Record<string, string>;
  };
  if (!data)
    return (
      <p role="status">
        {notice || "Loading messaging settings…"} {notice && <button onClick={() => load().catch((e) => setNotice(e.message))}>Retry</button>}
      </p>
    );
  const confirmAction = (route: string, label: string, note: string) =>
    confirm === route ? (
      <div className="message-confirm">
        <p>{note}</p>
        <button onClick={() => act(route, { confirmed: true }, label + " complete.")}>Confirm {label}</button>{" "}
        <button onClick={() => setConfirm("")}>Cancel</button>
      </div>
    ) : (
      <button onClick={() => setConfirm(route)}>{label}</button>
    );
  return (
    <fieldset className="messaging-settings" disabled={busy}>
      <label className="set-row">
        <span>Agent messaging</span>
        <input type="checkbox" checked={data.policy.enabled} onChange={(e) => act("policy", { enabled: e.target.checked }, "Messaging policy saved.")} />
      </label>
      <label className="set-row">
        <span>Require approval for first contact</span>
        <input
          type="checkbox"
          checked={data.policy.firstContactApproval}
          onChange={(e) => act("policy", { firstContactApproval: e.target.checked }, "Approval policy saved.")}
        />
      </label>
      <details>
        <summary>Limits and retention</summary>
        <form
          key={JSON.stringify(data.policy)}
          onSubmit={(e) => {
            const fields = form(e);
            const change: Record<string, number> = {};
            for (const key of Object.keys(labels) as Array<keyof typeof labels>) {
              const value = Number(fields[key]) * (key === "heldExpiryMs" ? 60000 : 1);
              if (value !== data.policy[key]) change[key] = value;
            }
            act("policy", change, "Limits saved.");
          }}
        >
          {(Object.keys(labels) as Array<keyof typeof labels>).map((key) => {
            const scale = key === "heldExpiryMs" ? 60000 : 1;
            return (
              <label key={key} className="set-row">
                {labels[key]}
                <input
                  required
                  type="number"
                  name={key}
                  step={key === "heldExpiryMs" ? "any" : 1}
                  min={data.bounds[key].min / scale}
                  max={data.bounds[key].max / scale}
                  defaultValue={data.policy[key] / scale}
                />
              </label>
            );
          })}
          <button>Save limits</button>
        </form>
      </details>
      <details>
        <summary>Projects and directions</summary>
        {data.registered.map((p) => (
          <div className="set-row" key={p.root}>
            <span>{p.display}</span>
            <button onClick={() => act("projects", { action: "unregister", path: p.root }, "Project removed.")}>Remove</button>
          </div>
        ))}
        <form onSubmit={(e) => act("projects", { action: "register", ...form(e) }, "Project registered.")}>
          <label>
            Project folder
            <input required name="path" placeholder="Absolute folder path" />
          </label>
          <button>Register project</button>
        </form>
        {data.directions.map((d) => (
          <div className="set-row" key={JSON.stringify([d.from, d.to])}>
            <span>
              {d.from} → {d.to}
              {d.replies ? " · replies allowed" : ""}
            </span>
            <button onClick={() => act("directions", { ...d, action: "remove" }, "Direction removed.")}>Remove</button>
          </div>
        ))}
        <form
          onSubmit={(e) => {
            const f = form(e);
            act("directions", { ...f, action: "allow", replies: f.replies === "on" }, "Direction allowed.");
          }}
        >
          <label>
            From project
            <input required name="from" list="message-projects" />
          </label>
          <label>
            To project
            <input required name="to" list="message-projects" />
          </label>
          <datalist id="message-projects">
            {data.registered.map((p) => (
              <option key={p.root} value={p.root} />
            ))}
          </datalist>
          <label>
            <input type="checkbox" name="replies" defaultChecked /> Allow replies
          </label>
          <button>Allow direction</button>
        </form>
      </details>
      <details>
        <summary>Session pairs and agent access</summary>
        {data.pairs.map((p) => (
          <div className="set-row" key={JSON.stringify([p.a, p.b])}>
            <span>
              {p.a} ↔ {p.b}
            </span>
            <button onClick={() => act("pairs", { ...p, action: "revoke" }, "Pair approval removed.")}>Revoke approval</button>
          </div>
        ))}
        <form onSubmit={(e) => act("pairs", { action: "approve", ...form(e) }, "Pair approved.")}>
          <label>
            First session
            <input name="a" required placeholder="agent:session" />
          </label>
          <label>
            Second session
            <input name="b" required placeholder="agent:session" />
          </label>
          <button>Approve pair</button>
        </form>
        {data.revocations.map(({ subject }) => {
          const s = subject.kind === "integration" ? { integration: subject.integration } : { session: subject.agent + ":" + subject.sessionId };
          const name = Object.values(s)[0];
          return (
            <div className="set-row" key={name}>
              <span>{name} · revoked</span>
              <button onClick={() => act("access", { action: "restore", ...s }, "Access restored.")}>Restore</button>
            </div>
          );
        })}
        <form
          onSubmit={(e) => {
            const f = form(e);
            act("access", { action: "revoke", [f.kind]: f.subject }, "Access revoked.");
          }}
        >
          <label>
            Revoke access for
            <select name="kind">
              <option value="session">Session</option>
              <option value="integration">Integration</option>
            </select>
          </label>
          <label>
            Identifier
            <input name="subject" required placeholder="agent:session or integration" />
          </label>
          <button>Revoke access</button>
        </form>
        {confirmAction("access/reset", "Reset agent access", "This replaces the agent key and ends every active grant.")}
      </details>
      <details>
        <summary>Workbench access</summary>
        {confirmAction("sign-out-browsers", "Sign out browsers", "All paired browsers will need a fresh sign-in link from the desktop app.")}
      </details>
      <details open={data.pending > 0 || undefined}>
        <summary>Message cleanup{data.pending > 0 ? " · " + data.pending + " pending" : ""}</summary>
        <p>Clears local message content and declines pending approvals. External transcripts and provider-held copies cannot be recalled.</p>
        {confirmAction("purge", "Purge local content", "Clear retained text for all messages? Delivery records are kept.")}
        {data.pending > 0 && <button onClick={() => act("cleanup", {}, "Cleanup retried.")}>Retry pending cleanup</button>}
      </details>
      {notice && <p role="status">{notice}</p>}
    </fieldset>
  );
}
