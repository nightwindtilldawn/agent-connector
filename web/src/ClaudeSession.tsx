import { useCallback, useEffect, useRef, useState } from "react";
import {
  samples,
  challengePrompt,
  validQuestion,
  type ClaudeAction,
  type ClaudeView,
  type Sample,
  type TrialAction,
  type TrialBridge,
} from "../../src/api-routes/workbench.ts";
import { AgentLogo } from "./AgentLogo.tsx";
import { AgentPage } from "./AgentWorkspace.tsx";
import { api, ApiWriteError } from "./api.ts";
import { Markdown } from "./markdown.tsx";
import { ClaudeConversation, ConversationSpending } from "./ClaudeConversation.tsx";
import {
  Actions,
  Button,
  CardHelp,
  Confirm,
  Dialog,
  Disclosure,
  EmptyState,
  Identity,
  Notice,
  ProgressBar,
  Select,
  SettingRow,
  StatusItem,
  StatusList,
  Switch,
  TextField,
  TextArea,
} from "./ui/index.ts";

declare global {
  interface Window {
    claudeTrial?: TrialBridge;
  }
}

const status = {
  idle: "Ready",
  running: "Answering…",
  approval: "Needs approval",
  completed: "Completed",
  partial: "Partial reply",
  cancelled: "Cancelled",
  failed: "Failed",
};
const active = (v: ClaudeView) => v.status === "running" || v.status === "approval";
const usd = (n: number) => "$" + (n / 100).toFixed(2);
const estimate = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 6 });

/** Only the isolated desktop host returns a session. Read the same session again on reopening.
 * Poll serially while mounted. A read in flight at the start of a write cannot undo its answer.
 * A lost write acknowledgement calls for a new read, never an automatic retry of a decision or send. */
export function useClaudeSession(conversationsOnly = false) {
  const [view, show] = useState<ClaudeView>();
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [stale, setStale] = useState(false);
  const [problem, fail] = useState("");
  const sequence = useRef(0);
  const shown = useRef(0);
  const writing = useRef(false);
  const lifetime = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    return () => controller.abort();
  }, []);
  const read = useCallback(async () => {
    if (writing.current) return;
    const number = ++sequence.current;
    const signal = lifetime.current!.signal;
    try {
      if (conversationsOnly && window.claudeTrial) {
        setLoaded(true);
        return;
      }
      const result = window.claudeTrial ? await window.claudeTrial.read() : await api.claudeAgent(AbortSignal.any([signal, AbortSignal.timeout(5000)]));
      if (signal.aborted || number <= shown.current) return;
      shown.current = number;
      show(result.available && (!conversationsOnly || (result.conversation && !result.trial)) ? result : undefined);
      setLoaded(true);
      setStale(false);
    } catch (error) {
      if (signal.aborted || number <= shown.current) return;
      setStale(true);
      throw error;
    }
  }, [conversationsOnly]);
  useEffect(() => {
    if (conversationsOnly) void read().catch(() => {});
  }, [conversationsOnly, read]);
  useEffect(() => {
    if (!view || busy) return;
    let stopped = false;
    const poll = () =>
      void read().catch(() => {
        if (!stopped) timer = window.setTimeout(poll, 2000);
      });
    let timer = window.setTimeout(poll, stale ? 2000 : active(view) ? 200 : 2500);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [view, busy, stale, read]);
  async function change(body: TrialAction) {
    if (writing.current || !view || body.revision !== view.revision) return;
    writing.current = true;
    shown.current = ++sequence.current;
    setBusy(true);
    fail("");
    const signal = lifetime.current!.signal;
    try {
      const perform = async () => {
        if (body.action === "prompt" || body.action === "select" || body.action === "continue") {
          if (!view.conversation || view.trial || window.claudeTrial) throw Error();
        }
        if (view.trial && window.claudeTrial) return window.claudeTrial.change(body);
        if (view.trial || window.claudeTrial || body.action === "save" || body.action === "remove" || body.action === "check" || "question" in body)
          throw Error();
        return api.changeClaudeAgent(body, AbortSignal.any([signal, AbortSignal.timeout(10000)]));
      };
      const next = await perform();
      if (!signal.aborted) {
        show(next);
        setStale(false);
        return true;
      }
    } catch (error) {
      if (!signal.aborted) {
        fail(
          body.action === "save" || body.action === "check"
            ? "Couldn’t confirm the key check. Refresh the session before trying again."
            : error instanceof ApiWriteError
              ? error.message
              : "Couldn’t confirm the action. Check the conversation before trying again.",
        );
        setStale(true);
      }
    } finally {
      writing.current = false;
      if (!signal.aborted) setBusy(false);
    }
  }
  return { view, loaded, busy, stale, problem, read, change };
}
export type ClaudeSession = ReturnType<typeof useClaudeSession>;
type Props = { session: ClaudeSession; view: ClaudeView };

function pauseReason(v: ClaudeView) {
  if (v.conversation && !v.trial) return;
  if (v.trial?.challenge && v.trial.analysisUnavailable)
    return v.ownerPaused ? "Spending is paused." : "No new prompt is available for this trial. Existing reservations stay on the ledger.";
  if (v.trial?.challenge && v.status === "completed") return "Prompt complete. The earlier $0.08 remains on hold.";
  if (v.trial?.analysis && v.lastMeasurement?.provisional && !active(v) && v.reservedCents === 4)
    return (v.ownerPaused ? "Spending is paused. " : "") + "The earlier greeting’s $0.04 remains reserved until its usage is verified.";
  if ((v.trial?.analysis || v.trial?.analysisUnavailable) && v.ownerPaused) return "You paused spending. This trial will stay paused.";
  if (v.trial?.analysisUnavailable) return "Analysis is unavailable. It requires one unresolved greeting on this account and a separate spending confirmation.";
  if (v.trial && v.status === "partial") return;
  if (v.trial?.used && v.reservedCents && !active(v)) return "Spending is blocked. This request will not be retried.";
  if (v.trial?.used && !active(v)) return "The single request has been used. Check your Anthropic workspace for the final charge.";
  if (v.trial && !v.trial.checked) return;
  if (!v.enabled) return "The sample account is off. Turn it on in Settings → Integrations.";
  if (v.ownerPaused) return "You paused spending. A corrected report cannot lift your pause.";
  if (v.exhausted) return "The remaining budget cannot cover another prompt.";
  if (v.discrepancy) return "Spending is paused while the provider total differs significantly from the estimate.";
  if (v.blocked && !active(v) && !v.notice) return "Spending is blocked. Outstanding costs stay reserved. Restart the offline demo for a fresh ledger.";
}

function sessionStatus(view: ClaudeView) {
  if (view.trial?.challenge && view.status === "completed") return "Prompt complete";
  if (view.trial?.challenge && (view.status === "failed" || view.status === "cancelled")) return status[view.status];
  if (view.status === "partial") return view.turns.at(-1)?.text.trim() ? status.partial : "No reply";
  if (view.trial?.analysisUnavailable) return view.ownerPaused ? "Paused by you" : "Analysis unavailable";
  if (view.trial?.analysis && view.status === "completed") return "Analysis complete";
  if (view.trial?.analysis && view.lastMeasurement?.provisional && (view.status === "cancelled" || view.status === "failed"))
    return view.status === "cancelled" ? "Analysis cancelled" : "Client failed";
  if (view.trial?.used && view.reservedCents && !active(view)) return "Usage unverified";
  if (view.trial && !view.trial.checked) return view.trial.saved ? "Key saved" : "Set up API key";
  if (!view.enabled) return "Account off";
  if (view.ownerPaused) return "Paused by you";
  if (view.discrepancy || view.exhausted || (view.blocked && view.status === "idle")) return "Spending blocked";
  return status[view.status];
}

/** The statement total may cover fewer turns than the estimate. Never add it to the estimate. */
function Spending({ session, view }: Props) {
  const measured = view.estimatedMicros / 1_000_000;
  const limit = view.stopCents / 100;
  const pending = !!view.trial && view.reservedCents > 0 && !view.estimatedMicros;
  const pause: ClaudeAction = { revision: view.revision, action: view.ownerPaused ? "resume" : "pause" };
  return (
    <div className="ui-stack">
      <StatusList wrap>
        <StatusItem tone="neutral" label="Estimated token cost" value={pending ? "Pending" : estimate.format(measured)} />
        <StatusItem
          tone="neutral"
          label={view.trial ? "Provider report" : "Sample report"}
          value={view.reportedCents === null ? (view.trial ? "Not connected" : "Pending") : usd(view.reportedCents)}
        />
        <StatusItem tone="neutral" label="Budget on hold" value={usd(view.reservedCents)} />
      </StatusList>
      <CardHelp>Completed estimates count against the budget with a 20% buffer. Matching reports replace those estimates and their buffer.</CardHelp>
      {view.reservedCents > 0 && <CardHelp>Holds reduce the available budget before sending. Only measured tokens count toward the cost shown below.</CardHelp>}
      {view.lastMeasurement && (
        <CardHelp>
          Last measured request · {view.lastMeasurement.model} · {view.lastMeasurement.input} input tokens · {view.lastMeasurement.output} output tokens ·{" "}
          {estimate.format(view.lastMeasurement.micros / 1_000_000)} estimated
          {view.lastMeasurement.provisional ? " · Provisionally settled" : " · Settlement pending"}
        </CardHelp>
      )}
      <ProgressBar
        label="Estimated token cost in USD against the stop threshold"
        value={Math.min(measured, limit)}
        max={limit}
        tone={measured >= limit ? "warning" : "info"}
      />
      <Actions>
        <span className="ui-row-help">
          {pending ? "Awaiting usage" : estimate.format(measured) + " estimated"} · {usd(view.stopCents)} limit · {view.requests}{" "}
          {view.requests === 1 ? "request" : "requests"}
        </span>
        {(!view.trial || (view.trial.checked && !(view.trial.analysis && view.ownerPaused))) && (
          <Button
            size="sm"
            subject={JSON.stringify(pause)}
            disabled={session.busy || (session.stale && view.ownerPaused)}
            onClick={() => session.change(pause)}
          >
            {view.ownerPaused ? "Lift my pause" : "Pause spending"}
          </Button>
        )}
      </Actions>
    </div>
  );
}

function Feedback({ session, view }: Props) {
  const reason = pauseReason(view);
  return (
    <>
      {reason && <Notice tone="warning">{reason}</Notice>}
      {view.notice && <Notice tone={view.status === "failed" ? "danger" : "info"}>{view.notice}</Notice>}
      {session.problem && <Notice tone="danger">{session.problem}</Notice>}
      {session.stale && (
        <Notice
          tone="warning"
          actions={
            <Button disabled={session.busy} onClick={() => void session.read().catch(() => {})}>
              Check session
            </Button>
          }
        >
          Session details may be out of date.
        </Notice>
      )}
    </>
  );
}

function Turn({ turn }: { turn: ClaudeView["turns"][number] }) {
  return (
    <div className="ui-stack">
      <div className="ui-row-help">You · {turn.prompt}</div>
      {turn.text && (
        <div>
          <Identity agent="claude-agent" title="Claude Agent" />
          <Markdown text={turn.text} />
        </div>
      )}
    </div>
  );
}

function TrialControls({ view, session }: Props) {
  const [question, setQuestion] = useState(challengePrompt);
  const field = useRef<HTMLInputElement | null>(null);
  const [filled, setFilled] = useState(false);
  const [workspaceId, setWorkspaceId] = useState(view.trial?.workspace ?? "");
  const workspace = workspaceId.trim() || undefined;
  const { revision, trial } = view;
  if (!trial) return null;
  const locked = session.busy || session.stale;
  const pending = active(view);
  const save = () => {
    const input = field.current;
    if (!input || !input.value.trim()) return;
    const key = input.value.trim();
    input.value = "";
    setFilled(false);
    void session.change({ action: "save", revision, key, ...(workspace && { workspace }) });
  };
  const last = view.turns.at(-1);
  return (
    <div className="ui-stack">
      {!trial.analysisUnavailable && !pending && !trial.used && (!view.reservedCents || (trial.analysis && !trial.checked)) && (
        <>
          {!trial.analysis && (
            <TextField
              label={trial.saved ? "Replace Anthropic API key" : "Anthropic API key"}
              type="password"
              autoComplete="off"
              spellCheck={false}
              autoCapitalize="none"
              placeholder="sk-ant-…"
              disabled={session.busy}
              help="Use a Developer API key from Claude Console. The check contacts Anthropic. Windows encrypts the saved key."
              onChange={(event) => {
                field.current = event.currentTarget;
                setFilled(!!event.currentTarget.value.trim());
              }}
            />
          )}
          {(!trial.checked || filled) && (
            <TextField
              label="Workspace ID (optional)"
              placeholder="wrkspc_…"
              autoComplete="off"
              spellCheck={false}
              maxLength={103}
              value={workspaceId}
              disabled={session.busy}
              help="Only required for an organization key. Enter the ID from Claude Console → Workspaces each time you reconnect."
              onChange={(event) => setWorkspaceId(event.currentTarget.value)}
            />
          )}
          {trial.checked && !filled && trial.workspace && <CardHelp>Verified workspace · {trial.workspace}</CardHelp>}
          <Actions>
            {!trial.analysis && (
              <Button variant={filled ? "primary" : "secondary"} disabled={!filled || locked} onClick={save}>
                Check and save key
              </Button>
            )}
            {trial.saved && !trial.checked && (
              <Button disabled={locked || filled} onClick={() => session.change({ action: "check", revision, ...(workspace && { workspace }) })}>
                Check saved key
              </Button>
            )}
          </Actions>
          {view.verificationIssue && !session.busy && (
            <Notice tone="danger">
              {view.verificationIssue} {trial.saved && "The saved key is inactive until you check it again."}
            </Notice>
          )}
        </>
      )}
      {trial.saved && !pending && (
        <Actions>
          <Confirm
            label="Remove key"
            subject={revision}
            disabled={locked}
            question="Remove the saved key from this computer? Spending and reservations stay on the ledger."
            onConfirm={() => session.change({ action: "remove", revision })}
          />
        </Actions>
      )}
      {last && (
        <div aria-live="polite">
          <div className="ui-row-help">You · {last.prompt}</div>
          {last.text.trim() && (
            <>
              <strong>Claude Agent</strong>
              <Markdown text={last.text} />
            </>
          )}
        </div>
      )}
      {trial.challenge && !trial.analysisUnavailable && !last && !trial.used && (
        <>
          <TextArea
            label="Your prompt"
            value={question}
            rows={7}
            maxLength={800}
            disabled={locked}
            onChange={(event) => setQuestion(event.currentTarget.value)}
            help={question.length + " / 800 characters · Up to 10 lines. Only this text goes to Anthropic. Leave out secrets and private data."}
            error={!validQuestion(question) ? "Enter a new plain-text prompt without credentials or hidden characters." : undefined}
          />
          <CardHelp>
            One Sonnet 4.6 request · Up to 2,048 output tokens · No project, history or tools. Confirmation sets a $1.00 budget with a $0.99 stop. The earlier
            $0.08 stays on hold. This prompt reserves $0.06.
          </CardHelp>
        </>
      )}
      {!trial.challenge && !trial.analysisUnavailable && !last && !trial.used && (
        <CardHelp>
          {trial.analysis
            ? "The greeting’s $0.04 stays reserved. Confirming adds one $0.04 reservation for Sonnet 4.6 at api.anthropic.com. Up to 512 output tokens."
            : "One paid Sonnet 4.6 request to api.anthropic.com. Up to 128 output tokens."}{" "}
          Only “{trial.analysis ?? samples.hello}” is sent. No project, history or tools.
        </CardHelp>
      )}
      {pending ? (
        <Actions>
          <Button disabled={session.busy} onClick={() => session.change({ action: "cancel", revision })}>
            Cancel request
          </Button>
        </Actions>
      ) : (
        !trial.analysisUnavailable &&
        trial.checked &&
        !trial.used && (
          <Actions>
            <Button
              variant="primary"
              disabled={locked || filled || view.blocked || (trial.challenge && !validQuestion(question))}
              subject={revision}
              onClick={() =>
                session.change(
                  trial.challenge
                    ? { action: "send", sample: "analysis", revision, question }
                    : { action: "send", sample: trial.analysis ? "analysis" : "hello", revision },
                )
              }
            >
              {trial.challenge ? "Review and send prompt" : trial.analysis ? "Send paid analysis" : "Send paid greeting"}
            </Button>
          </Actions>
        )
      )}
      <Feedback session={session} view={view} />
    </div>
  );
}

function Conversation({ view, session }: Props) {
  const [sample, pick] = useState<Sample>("hello");
  const approval = view.status === "approval" ? view.approval : undefined;
  const focus = useRef<HTMLDivElement>(null);
  const id = approval?.id;
  useEffect(() => {
    if (id) focus.current?.focus();
  }, [id]);
  const { revision } = view;
  const choice = sample === "followup" && !view.resumable ? "hello" : sample;
  const send: ClaudeAction = { revision, action: "send", sample: choice };
  const fresh: ClaudeAction = { revision, action: "new" };
  const cancel: ClaudeAction = { revision, action: "cancel" };
  const locked = session.busy || session.stale;
  const halted = view.blocked || !!pauseReason(view);
  const last = view.turns.at(-1);
  return (
    <div className="ui-stack">
      <p className="ui-group-help">Local replies and sample costs only. Closing this window keeps the session open.</p>
      {view.turns.length > 1 && (
        <Disclosure summary="Earlier prompts" meta={view.turns.length - 1}>
          {view.turns.slice(0, -1).map((turn, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: turns are appended in conversation order
            <Turn key={index} turn={turn} />
          ))}
        </Disclosure>
      )}
      {last && (
        <div aria-live="polite">
          <Turn turn={last} />
        </div>
      )}
      <span role="status">{sessionStatus(view)}</span>
      {approval && (
        <div tabIndex={-1} ref={focus}>
          <Notice tone="warning" title="Allow this tool once?">
            <div className="claude-tool-request">{approval.description}</div>
            <div>Expires at {new Date(approval.expires).toLocaleTimeString()}.</div>
          </Notice>
        </div>
      )}
      {!active(view) && (
        <Select label="Sample prompt" value={choice} disabled={locked || halted} onChange={(e) => pick(e.target.value as Sample)}>
          {Object.entries(samples)
            .filter(([key]) => key !== "analysis")
            .map(([key, label]) => (
              <option key={key} value={key} disabled={key === "followup" && !view.resumable}>
                {label}
              </option>
            ))}
        </Select>
      )}
      <Actions>
        {approval &&
          [true, false].map((allow) => {
            const body: ClaudeAction = { revision, action: "decide", id: approval.id, allow };
            return (
              <Button
                key={String(allow)}
                variant={allow ? "primary" : "secondary"}
                disabled={locked || Date.now() >= approval.expires || (allow && halted)}
                subject={JSON.stringify(body)}
                onClick={() => {
                  if (Date.now() < approval.expires) void session.change(body);
                }}
              >
                {allow ? "Allow once" : "Deny"}
              </Button>
            );
          })}
        {active(view) ? (
          <Button subject={JSON.stringify(cancel)} disabled={session.busy} onClick={() => session.change(cancel)}>
            Cancel prompt
          </Button>
        ) : (
          <>
            <Button subject={JSON.stringify(send)} variant="primary" disabled={locked || halted} onClick={() => session.change(send)}>
              Send sample
            </Button>
            {last && (
              <Confirm
                label="New conversation"
                subject={JSON.stringify(fresh)}
                disabled={locked}
                question="Clear this conversation? Spending and reservations stay on the ledger."
                onConfirm={() => session.change(fresh)}
              />
            )}
          </>
        )}
      </Actions>
      <Spending session={session} view={view} />
      <Feedback session={session} view={view} />
    </div>
  );
}

function OpenSession({ entry = false, ...props }: Props & { entry?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        variant={entry ? "secondary" : "primary"}
        wrap
        icon={entry ? <AgentLogo agent="claude-agent" label="" size={16} /> : undefined}
        onClick={() => setOpen(true)}
      >
        {entry ? (props.view.trial ? "Open Claude Agent · API" : "Open Claude Agent · Offline") : "Open conversation"}
      </Button>
      <Dialog open={open} title={props.view.trial ? "Claude Agent · API" : "Claude Agent · Offline"} onClose={() => setOpen(false)}>
        {props.view.trial ? (
          <>
            <TrialControls {...props} />
            <Spending {...props} />
          </>
        ) : (
          <Conversation {...props} />
        )}
      </Dialog>
    </>
  );
}

/** Workbench only. The Team launcher and the native project choice cannot open an API session. */
export function ClaudeEntry({ rail = false, onClaude }: { rail?: boolean; onClaude?: () => void }) {
  const session = useClaudeSession(rail);
  const { read, view } = session;
  useEffect(() => {
    if (!rail) void read().catch(() => {});
  }, [read, rail]);
  if (view?.conversation && !view.trial && !window.claudeTrial && onClaude)
    return rail ? (
      <div data-claude-rail="">
        <Button variant="quiet" icon={<AgentLogo agent="claude-agent" label="" size={16} />} onClick={onClaude}>
          Claude Agent{view.status === "approval" ? " · Approval" : ""}
        </Button>
      </div>
    ) : (
      <Button variant="primary" icon={<AgentLogo agent="claude-agent" label="" size={16} />} onClick={onClaude}>
        Open Claude Agent
      </Button>
    );
  if (rail) return null;
  return view ? <OpenSession entry session={session} view={view} /> : null;
}

export function ClaudePage({ back, settingsOpen }: { back: () => void; settingsOpen: boolean }) {
  const session = useClaudeSession(true);
  const { view } = session;
  if (!view?.conversation || view.trial || window.claudeTrial)
    return (
      <main className="workspaceRoot">
        <EmptyState
          action={
            <Actions>
              <Button onClick={back}>Back to workspace</Button>
              {session.stale && <Button onClick={() => void session.read().catch(() => {})}>Try again</Button>}
            </Actions>
          }
        >
          {session.stale
            ? "Couldn’t read the conversation."
            : session.loaded
              ? "This desktop does not have an offline conversation host."
              : "Opening Claude Agent…"}
        </EmptyState>
      </main>
    );
  return <ClaudeConversation view={view} conversation={view.conversation} session={session} back={back} settingsOpen={settingsOpen} />;
}

export function ClaudeSettings({ view, session, onClaude }: Props & { onClaude: () => void }) {
  const account: ClaudeAction = { revision: view.revision, action: view.enabled ? "disable" : "enable" };
  const conversation = !view.trial && !window.claudeTrial ? view.conversation : undefined;
  return (
    <AgentPage
      agent="claude-agent"
      title="Claude Agent"
      status={(view.trial ? "API · Supervised · " : "API · Offline · ") + sessionStatus(view)}
      connected={view.enabled && !view.blocked && !view.ownerPaused}
      warn={view.blocked || view.ownerPaused || view.status === "approval"}
      fields={
        <>
          <div className="agent-fields">
            <div>
              <strong>{view.trial ? "API account" : conversation ? "Offline account" : "Sample account"}</strong>
              <div className="agent-read">{view.account}</div>
            </div>
            <div>
              <strong>Session type</strong>
              <div className="agent-read">Personal · Desktop only</div>
            </div>
          </div>
          {view.trial ? (
            <TrialControls session={session} view={view} />
          ) : (
            <>
              <CardHelp>
                {conversation
                  ? "Offline project · " + conversation.project + " · Tools require approval. Live spending is off."
                  : "The client uses local replies and synthetic credentials. Live requests are off."}
              </CardHelp>
              <Feedback session={session} view={view} />
            </>
          )}
        </>
      }
      usageCard={
        <>
          <div className="agent-heading" id="claude-agent-budget">
            Monitored Budget
          </div>
          {conversation ? <ConversationSpending session={session} view={view} conversation={conversation} /> : <Spending session={session} view={view} />}
        </>
      }
      details={
        <CardHelp>
          {conversation
            ? "Each prompt has an adaptive output limit of up to 8,192 tokens. Only the selected conversation and approved offline project tools are available."
            : view.trial?.challenge
              ? "The gateway estimates token costs. The prompt has a $0.05 estimated ceiling. Anthropic determines the actual charge."
              : view.trial
                ? "The gateway estimates token costs. Check the final charge in Anthropic Console. Each approved request reserves $0.04 with a $0.03 estimated ceiling. This is not a provider spending guarantee."
                : "The gateway estimates token costs. Sample monthly reports automatically adjust the balance. The stop threshold always applies."}
        </CardHelp>
      }
      footer={
        view.trial ? (
          <CardHelp>{view.trial.challenge ? "$0.06 reserved for the new prompt" : "$0.04 reserved per request"} · Final charge in Anthropic Console</CardHelp>
        ) : (
          <Actions>
            {conversation ? (
              <Button variant="primary" onClick={onClaude}>
                Open conversation
              </Button>
            ) : (
              <OpenSession session={session} view={view} />
            )}
          </Actions>
        )
      }
    >
      {!view.trial && !conversation && (
        <SettingRow id="claude-account" label="Allow offline prompts" help="Turning off this account stops any active prompt and ends the session.">
          <Switch
            state
            labelledBy="claude-account"
            subject={JSON.stringify(account)}
            checked={view.enabled}
            disabled={session.busy || session.stale}
            onChange={() => void session.change(account)}
          />
        </SettingRow>
      )}
    </AgentPage>
  );
}
