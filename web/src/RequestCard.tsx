// A request waiting for the user, from any agent: a tool call to allow or
// deny, questions to answer, or a plan to approve. The card names the agent.
import { useState } from "react";
import { AgentLogo } from "./AgentLogo.tsx";
import { AGENTS, api, type Decision, type PendingRequest } from "./api.ts";

/** Agents whose answer can carry the user's words back with a denial. */
const DENY_WITH_WORDS = new Set(["claude", "codex"]);

export function RequestCard({ request }: { request: PendingRequest }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const send = async (decision: Decision) => {
    setBusy(true);
    setError(null);
    try {
      await api.decide(request.id, decision);
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };
  return (
    <section
      className="card"
      role="group"
      aria-label={`${AGENTS[request.agent]?.name ?? request.agent} waits for you: ${request.kind === "question" ? "question" : request.kind === "plan" ? "plan" : request.toolName}, ${request.summary}`}
    >
      <div className="card-head">
        <AgentLogo agent={request.agent} size={16} />
        <span className="card-kind">{request.kind === "question" ? "Question" : request.kind === "plan" ? "Plan" : request.toolName}</span>
        <span className="card-title">{request.summary}</span>
      </div>
      {request.kind === "question" ? (
        <Questions request={request} busy={busy} send={send} />
      ) : request.kind === "plan" ? (
        <Plan request={request} busy={busy} send={send} />
      ) : (
        <Permission request={request} busy={busy} send={send} />
      )}
      {error && (
        <div className="card-error" role="alert">
          {error}
        </div>
      )}
    </section>
  );
}

interface Props {
  request: PendingRequest;
  busy: boolean;
  send: (d: Decision) => void;
}

function Permission({ request, busy, send }: Props) {
  const [replying, setReplying] = useState(false);
  const [message, setMessage] = useState("");
  return (
    <>
      {request.detail && <pre className="card-detail">{request.detail}</pre>}
      {replying ? (
        <div className="card-reply">
          <input
            autoFocus
            aria-label="Reason for denying"
            placeholder={`Tell ${AGENTS[request.agent]?.short ?? "the agent"} why, or what to do instead (optional)`}
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && !e.nativeEvent.isComposing && send({ kind: "deny", message })}
          />
          <button disabled={busy} className="danger" onClick={() => send({ kind: "deny", message })}>
            Deny
          </button>
          <button disabled={busy} onClick={() => setReplying(false)}>
            Back
          </button>
        </div>
      ) : (
        <div className="card-actions">
          <button disabled={busy} className="deny" onClick={() => send({ kind: "deny" })}>
            Deny
          </button>
          {DENY_WITH_WORDS.has(request.agent) && (
            <button disabled={busy} onClick={() => setReplying(true)}>
              Deny with reply…
            </button>
          )}
          <span className="spacer" />
          {request.alwaysRule && (
            <button
              disabled={busy}
              onClick={() => send({ kind: "always" })}
              title={
                request.sessionRead
                  ? "Desktop only. Covers later requests from any sender in this session. Expires on close."
                  : `Adds the rule ${request.alwaysRule}`
              }
            >
              {request.sessionRead ? "Allow" : "Always allow"} <code>{request.alwaysRule}</code>
            </button>
          )}
          <button disabled={busy} className="primary" onClick={() => send({ kind: "allow" })}>
            Allow once
          </button>
        </div>
      )}
    </>
  );
}

function Questions({ request, busy, send }: Props) {
  const [picked, setPicked] = useState<Record<string, string[]>>({});
  const [custom, setCustom] = useState<Record<string, string>>({});
  const toggle = (q: string, label: string, multi: boolean) =>
    setPicked((p) => {
      const now = p[q] ?? [];
      return { ...p, [q]: multi ? (now.includes(label) ? now.filter((l) => l !== label) : [...now, label]) : [label] };
    });
  const complete = request.questions.every((q) => (picked[q.question]?.length ?? 0) > 0 || custom[q.question]?.trim());
  return (
    <>
      {request.answerBlocked && <p role="status">{request.answerBlocked}</p>}
      {request.questions.map((q) => (
        <fieldset key={q.question} className="question" disabled={!!request.answerBlocked}>
          <legend>
            {q.header && <span className="q-header">{q.header}</span>} {q.question}
          </legend>
          {q.options.map((o) => (
            <label key={o.label} className="option">
              <input
                type={q.multiSelect ? "checkbox" : "radio"}
                name={q.question}
                checked={picked[q.question]?.includes(o.label) ?? false}
                onChange={() => toggle(q.question, o.label, q.multiSelect)}
              />
              <span>
                <strong>{o.label}</strong>
                {o.description && <span className="muted"> — {o.description}</span>}
              </span>
            </label>
          ))}
          <input
            className="other"
            aria-label={`Other answer to: ${q.question}`}
            placeholder={q.options.length ? "Other answer (optional)" : "Your answer"}
            value={custom[q.question] ?? ""}
            onChange={(e) => setCustom((c) => ({ ...c, [q.question]: e.target.value }))}
          />
        </fieldset>
      ))}
      <div className="card-actions">
        <button disabled={busy} onClick={() => send({ kind: "deny", message: "The user chose not to answer." })}>
          Skip
        </button>
        <span className="spacer" />
        <button
          disabled={busy || !!request.answerBlocked || !complete}
          className="primary"
          onClick={() =>
            send({
              kind: "answer",
              answers: Object.fromEntries(request.questions.map((q) => [q.question, { selected: picked[q.question] ?? [], custom: custom[q.question] }])),
            })
          }
        >
          Send answers
        </button>
      </div>
    </>
  );
}

function Plan({ request, busy, send }: Props) {
  const [feedback, setFeedback] = useState("");
  return (
    <>
      <pre className="card-detail plan">{request.plan}</pre>
      <div className="card-reply">
        <input
          aria-label="Feedback for the plan"
          placeholder="Feedback to keep planning (optional)"
          value={feedback}
          onChange={(e) => setFeedback(e.target.value)}
        />
        <button disabled={busy} onClick={() => send({ kind: "keep_planning", message: feedback })}>
          Keep planning
        </button>
      </div>
      <div className="card-actions">
        <span className="spacer" />
        <button disabled={busy} onClick={() => send({ kind: "approve_plan", acceptEdits: true })}>
          Approve and auto-accept edits
        </button>
        <button disabled={busy} className="primary" onClick={() => send({ kind: "approve_plan" })}>
          Approve
        </button>
      </div>
    </>
  );
}
