// A request waiting for the user, from any agent: a tool call to allow or
// deny, questions to answer, or a plan to approve. The card names the agent.
import { useRef, useState } from "react";
import { AgentLogo } from "./AgentLogo.tsx";
import { AGENTS, api, type Decision, type PendingRequest } from "./api.ts";
import { Markdown } from "./markdown.tsx";
import { Actions, Button, Checkbox, Disclosure, FieldMessage, Notice, TextField } from "./ui/index.ts";

/** Agents whose answer can carry the user's words back with a denial. */
const DENY_WITH_WORDS = new Set(["claude", "codex"]);

export function RequestCard({ request }: { request: PendingRequest }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submitting = useRef(false);
  // A provider may report the status of a permission or question without an answer transcript.
  // A receipt is never an invitation to submit the same decision again.
  const { delivery } = request;
  const receipt = delivery && !delivery.retryable && (request.kind !== "question" || Object.keys(delivery.answers).length === 0) ? delivery : null;
  const send = async (decision: Decision) => {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setError(null);
    try {
      await api.decide(request.id, decision);
    } catch (e) {
      submitting.current = false;
      setError((e as Error).message);
      setBusy(false);
    }
  };
  // The action and its payload are captured together. A draft or rule changed during
  // a held press must not be sent by the release of that press.
  const action = (decision: Decision) => ({
    subject: JSON.stringify([request.id, request.agent, request.sessionId, request.alwaysRule, request.sessionRead, decision]),
    onClick: () => send(decision),
  });
  return (
    <section
      className="card"
      role="group"
      aria-label={`${AGENTS[request.agent]?.name ?? request.agent} ${request.delivery ? "answer delivery" : "waits for you"}: ${request.kind === "question" ? "question" : request.kind === "plan" ? "plan" : request.toolName}, ${request.summary}`}
    >
      <div className="card-head">
        <AgentLogo agent={request.agent} size={16} />
        <span className="card-kind">{request.kind === "question" ? "Question" : request.kind === "plan" ? "Plan" : request.toolName}</span>
        <span className="card-title">{delivery && !receipt ? "Your answers" : request.summary}</span>
      </div>
      {receipt ? (
        <Notice tone={receipt.state === "uncertain" || receipt.state === "failed" ? "warning" : receipt.state === "delivered" ? "success" : "info"}>
          {receipt.reason ?? "This request is no longer awaiting a decision here."}
        </Notice>
      ) : request.kind === "question" ? (
        <Questions request={request} busy={busy} action={action} />
      ) : request.kind === "plan" ? (
        <Plan request={request} busy={busy} action={action} />
      ) : (
        <Permission request={request} busy={busy} action={action} />
      )}
      {error && (!request.delivery || request.delivery.state === "failed") && <FieldMessage urgent>{error}</FieldMessage>}
    </section>
  );
}

interface Props {
  request: PendingRequest;
  busy: boolean;
  action: (decision: Decision) => { subject: string; onClick: () => void };
}

function Permission({ request, busy, action }: Props) {
  const [replying, setReplying] = useState(false);
  const [message, setMessage] = useState("");
  return (
    <>
      {request.detail && <pre className="card-detail">{request.detail}</pre>}
      {replying ? (
        <Actions block>
          <TextField
            autoFocus
            aria-label="Reason for denying"
            placeholder={`Tell ${AGENTS[request.agent]?.short ?? "the agent"} why, or what to do instead (optional)`}
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && !e.repeat && !e.nativeEvent.isComposing && action({ kind: "deny", message }).onClick()}
          />
          <Button disabled={busy} variant="danger" {...action({ kind: "deny", message })}>
            Deny
          </Button>
          <Button subject={`${request.id}:back`} disabled={busy} onClick={() => setReplying(false)}>
            Back
          </Button>
        </Actions>
      ) : (
        <Actions block>
          <Button disabled={busy} variant="danger-quiet" {...action({ kind: "deny" })}>
            Deny
          </Button>
          {DENY_WITH_WORDS.has(request.agent) && (
            <Button subject={`${request.id}:reply`} disabled={busy} onClick={() => setReplying(true)}>
              Deny with reply…
            </Button>
          )}
          <span className="spacer" />
          {request.alwaysRule && (
            <Button
              {...action({ kind: "always" })}
              wrap
              disabled={busy}
              title={
                request.sessionRead
                  ? "Desktop only. Covers later requests from any sender in this session. Expires on close."
                  : `Adds the rule ${request.alwaysRule}`
              }
            >
              <span>
                {request.sessionRead ? "Allow" : "Always allow"} <code>{request.alwaysRule}</code>
              </span>
            </Button>
          )}
          <Button disabled={busy} variant="primary" {...action({ kind: "allow" })}>
            Allow once
          </Button>
        </Actions>
      )}
    </>
  );
}

function Questions({ request, busy, action }: Props) {
  const delivery = request.delivery;
  const previous = Object.entries(delivery?.answers ?? {});
  const [picked, setPicked] = useState<Record<string, string[]>>(() => Object.fromEntries(previous.map(([k, v]) => [k, v.selected ?? []])));
  const [custom, setCustom] = useState<Record<string, string>>(() => Object.fromEntries(previous.map(([k, v]) => [k, v.custom ?? ""])));
  if (delivery && !delivery.retryable) {
    const label = {
      failed: "Delivery failed · This question is no longer open for retry.",
      submitting: "Submitting · Waiting for the native queue",
      queued: "Queued · Waiting for the thread to record your answers",
      delivered: "Delivered · Recorded in this thread",
      uncertain: "Delivery uncertain · No receipt yet. Checking without resending.",
    }[delivery.state];
    return (
      <>
        <p role="status">{label}</p>
        {request.questions.map((q) => {
          const key = q.answerKey ?? q.question;
          const a = delivery.answers[key];
          return (
            <div className="question" key={key}>
              <span className="muted">{q.question}</span>
              <div>{[...(a?.selected ?? []), a?.custom?.trim()].filter(Boolean).join(", ")}</div>
            </div>
          );
        })}
      </>
    );
  }
  const toggle = (q: string, label: string, multi: boolean) =>
    setPicked((p) => {
      const now = p[q] ?? [];
      return { ...p, [q]: multi ? (now.includes(label) ? now.filter((l) => l !== label) : [...now, label]) : [label] };
    });
  const complete = request.questions.every((q) => (picked[q.answerKey ?? q.question]?.length ?? 0) > 0 || custom[q.answerKey ?? q.question]?.trim());
  return (
    <>
      {delivery && <FieldMessage urgent>Delivery failed. {delivery.reason} Your answers are saved.</FieldMessage>}
      {busy && <p role="status">Submitting answers…</p>}
      {request.answerBlocked && <p role="status">{request.answerBlocked}</p>}
      {request.questions.map((q) => (
        <fieldset key={q.answerKey ?? q.question} className="question" disabled={busy || !!request.answerBlocked}>
          <legend>
            {q.header && <span className="q-header">{q.header}</span>} {q.question}
          </legend>
          {q.options.map((o) => {
            const group = q.answerKey ?? q.question;
            const props = {
              name: request.id + ":" + group,
              checked: picked[group]?.includes(o.label) ?? false,
              onChange: () => toggle(group, o.label, q.multiSelect),
            };
            const label = (
              <span key={o.label}>
                <strong>{o.label}</strong>
                {o.description && <span className="muted"> — {o.description}</span>}
              </span>
            );
            // Keep native, initially unselected radios for provider-defined single-choice answers.
            return q.multiSelect ? (
              <Checkbox multiline key={o.label} label={label} {...props} />
            ) : (
              <label key={o.label} className="ui-checkbox ui-checkbox--long">
                <input type="radio" {...props} />
                {label}
              </label>
            );
          })}
          <TextField
            aria-label={`Other answer to: ${q.question}`}
            placeholder={q.options.length ? "Other answer (optional)" : "Your answer"}
            value={custom[q.answerKey ?? q.question] ?? ""}
            onChange={(e) => setCustom((c) => ({ ...c, [q.answerKey ?? q.question]: e.target.value }))}
          />
        </fieldset>
      ))}
      <Actions block>
        {request.canSkip !== false && (
          <Button disabled={busy} {...action({ kind: "deny", message: "The user chose not to answer." })}>
            Skip
          </Button>
        )}
        <span className="spacer" />
        <Button
          disabled={busy || !!request.answerBlocked || !complete}
          variant="primary"
          {...action({
            kind: "answer",
            answers: Object.fromEntries(
              request.questions.map((q) => [
                q.answerKey ?? q.question,
                { selected: picked[q.answerKey ?? q.question] ?? [], custom: custom[q.answerKey ?? q.question] },
              ]),
            ),
          })}
        >
          {delivery ? "Retry answers" : "Send answers"}
        </Button>
      </Actions>
    </>
  );
}

function Plan({ request, busy, action }: Props) {
  const [feedback, setFeedback] = useState("");
  return (
    <>
      <div className="card-detail card-plan">
        <Markdown text={request.plan ?? ""} />
      </div>
      {/* What is approved is the plan's text: here it is to the letter. */}
      <Disclosure summary="Exactly as written">
        <pre className="card-detail">{request.plan}</pre>
      </Disclosure>
      <Actions block>
        <TextField
          aria-label="Feedback for the plan"
          placeholder="Feedback to keep planning (optional)"
          value={feedback}
          onChange={(e) => setFeedback(e.target.value)}
        />
        <Button disabled={busy} {...action({ kind: "keep_planning", message: feedback })}>
          Keep planning
        </Button>
      </Actions>
      <Actions block>
        <span className="spacer" />
        <Button wrap disabled={busy} {...action({ kind: "approve_plan", acceptEdits: true })}>
          Approve and auto-accept edits
        </Button>
        <Button disabled={busy} variant="primary" {...action({ kind: "approve_plan" })}>
          Approve
        </Button>
      </Actions>
    </>
  );
}
