import { useCallback, useEffect, useState, type FormEvent } from "react";
import type { MessagingPolicy } from "../../src/messaging/workbench-types.ts";
import { messaging } from "./api.ts";

type Controls = {
  policy: MessagingPolicy;
  bounds: Record<Exclude<keyof MessagingPolicy, "schema" | "enabled" | "firstContactApproval">, { min: number; max: number }>;
};
type PolicyKey = keyof Controls["bounds"];
const labels: Record<PolicyKey, string> = {
  exchangeBudget: "Agent sends per exchange",
  sendsPerMinute: "Sends per session per minute",
  maxChars: "Characters per message",
  heldExpiryMs: "Approval timeout (minutes)",
  contentRetentionDays: "Keep content (days)",
  metadataRetentionDays: "Keep metadata (days)",
};
const LIMIT_KEYS: PolicyKey[] = ["exchangeBudget", "sendsPerMinute", "maxChars", "heldExpiryMs"];
const RETENTION_KEYS: PolicyKey[] = ["contentRetentionDays", "metadataRetentionDays"];
const scaleOf = (key: PolicyKey) => (key === "heldExpiryMs" ? 60000 : 1);
const plural = (n: number, one: string, many = one + "s") => `${n.toLocaleString()} ${n === 1 ? one : many}`;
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
  /** A form for some of the policy's numbers; saves only those that changed, through the same policy route. */
  const policyForm = (keys: PolicyKey[], saved: string) => (
    <form
      key={JSON.stringify(data.policy)}
      onSubmit={(e) => {
        const fields = form(e);
        const change: Record<string, number> = {};
        for (const key of keys) {
          const value = Number(fields[key]) * scaleOf(key);
          if (value !== data.policy[key]) change[key] = value;
        }
        act("policy", change, saved);
      }}
    >
      {keys.map((key) => (
        <label key={key} className="set-row">
          {labels[key]}
          <input
            required
            type="number"
            name={key}
            step={key === "heldExpiryMs" ? "any" : 1}
            min={data.bounds[key].min / scaleOf(key)}
            max={data.bounds[key].max / scaleOf(key)}
            defaultValue={data.policy[key] / scaleOf(key)}
          />
        </label>
      ))}
      <button>Save</button>
    </form>
  );
  const p = data.policy;
  const minutes = Math.round((p.heldExpiryMs / 60000) * 10) / 10;
  return (
    <fieldset className="messaging-settings" disabled={busy}>
      <label className="set-row">
        <span>Agent messaging</span>
        <input type="checkbox" checked={p.enabled} onChange={(e) => act("policy", { enabled: e.target.checked }, "Messaging policy saved.")} />
      </label>
      <label className="set-row">
        <span>Require first-contact approval</span>
        <input
          type="checkbox"
          checked={p.firstContactApproval}
          onChange={(e) => act("policy", { firstContactApproval: e.target.checked }, "Approval policy saved.")}
        />
      </label>

      <section className="message-category" aria-labelledby="msg-permissions">
        <h4 id="msg-permissions">Permissions</h4>
        <p className="set-help">Which projects, sessions and agents may message each other.</p>
        <details>
          <summary>
            Projects and directions · {plural(data.registered.length, "project")}, {plural(data.directions.length, "direction")}
          </summary>
          {data.registered.map((r) => (
            <div className="set-row" key={r.root}>
              <span>{r.display}</span>
              <button onClick={() => act("projects", { action: "unregister", path: r.root }, "Project removed.")}>Remove</button>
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
              {data.registered.map((r) => (
                <option key={r.root} value={r.root} />
              ))}
            </datalist>
            <label>
              <input type="checkbox" name="replies" defaultChecked /> Allow replies
            </label>
            <button>Allow direction</button>
          </form>
        </details>
        <details>
          <summary>Approved session pairs · {data.pairs.length}</summary>
          {data.pairs.map((pair) => (
            <div className="set-row" key={JSON.stringify([pair.a, pair.b])}>
              <span>
                {pair.a} ↔ {pair.b}
              </span>
              <button onClick={() => act("pairs", { ...pair, action: "revoke" }, "Pair approval removed.")}>Revoke approval</button>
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
        </details>
        <details>
          <summary>Agent access{data.revocations.length ? ` · ${data.revocations.length} revoked` : ""}</summary>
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
      </section>

      <section className="message-category" aria-labelledby="msg-limits">
        <h4 id="msg-limits">Communication limits</h4>
        <p className="set-help">How much agents can send, and how long an approval waits for you.</p>
        <details>
          <summary>
            {plural(p.exchangeBudget, "send")} per exchange · {p.sendsPerMinute} a minute · {plural(p.maxChars, "character")} · approvals expire after{" "}
            {plural(minutes, "minute")}
          </summary>
          {policyForm(LIMIT_KEYS, "Limits saved.")}
        </details>
      </section>

      <section className="message-category" aria-labelledby="msg-data">
        <h4 id="msg-data">Data &amp; privacy</h4>
        <p className="set-help">How long message text and records are kept, and removing them sooner.</p>
        <details>
          <summary>
            Retention · content {plural(p.contentRetentionDays, "day")}, metadata {plural(p.metadataRetentionDays, "day")}
          </summary>
          {policyForm(RETENTION_KEYS, "Retention saved.")}
        </details>
        <details open={data.pending > 0 || undefined}>
          <summary>Purge and cleanup{data.pending > 0 ? " · " + data.pending + " pending" : ""}</summary>
          <p>Clears local message content and declines pending approvals. External transcripts and provider-held copies cannot be recalled.</p>
          {confirmAction("purge", "Purge local content", "Clear retained text for all messages? Delivery records are kept.")}
          {data.pending > 0 && <button onClick={() => act("cleanup", {}, "Cleanup retried.")}>Retry pending cleanup</button>}
        </details>
      </section>
      {notice && <p role="status">{notice}</p>}
    </fieldset>
  );
}
