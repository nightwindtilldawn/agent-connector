import { useLayoutEffect, useRef, useState } from "react";
import { validPrompt, type ClaudeAction, type ClaudeView, type ConversationView } from "../../src/api-routes/workbench.ts";
import type { ClaudeSession } from "./ClaudeSession.tsx";
import { Markdown } from "./markdown.tsx";
import {
  Actions,
  Badge,
  Button,
  CardHelp,
  ChevronLeftIcon,
  Composer,
  Dialog,
  Disclosure,
  FieldMessage,
  Identity,
  Menu,
  Notice,
  PlusIcon,
  ProgressBar,
  Select,
  SettingsGroup,
  StatusItem,
  StatusList,
} from "./ui/index.ts";
import "./claude-conversation.css";

type Props = {
  session: Pick<ClaudeSession, "busy" | "stale" | "problem" | "read"> & { change(action: ClaudeAction): Promise<boolean | undefined> };
  view: ClaudeView;
  conversation: ConversationView;
};
const dollars = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 6 });
const cost = (micros: number | null) => (micros === null ? "Unknown" : dollars.format(micros / 1_000_000));
const cents = (n: number) => dollars.format(n / 100);
const number = (n: number) => n.toLocaleString("en-US");

function holdReason(view: ClaudeView) {
  if (!view.enabled) return "This account is unavailable. Reopen the conversation.";
  if (view.ownerPaused) return "You paused spending. Only you can lift this pause.";
  if (view.discrepancy) return "Spending is paused because the aggregate report differs significantly from the estimate.";
  // The reservation for an active turn blocks a second prompt, including when
  // the whole available allowance is on hold. Its tool decision still stands.
  if (view.status === "running" || view.status === "approval") return;
  if (view.exhausted) return "The remaining budget cannot cover another request.";
  if (view.blocked) return "Spending is blocked. Unresolved charges stay reserved.";
}

/** Reported credits and payments are a breakdown of cost. Only the ledger determines spendable funds. */
export function ConversationSpending({ view, conversation: c, session }: Props) {
  const pause: ClaudeAction = { revision: view.revision, action: view.ownerPaused ? "resume" : "pause" };
  const held = view.reservedCents;
  const counted = view.budgetCents + held;
  const reason = holdReason(view);
  return (
    <div className="ui-stack">
      <StatusList wrap>
        <StatusItem tone="neutral" label="Estimated cost" value={cost(view.estimatedMicros)} />
        <StatusItem tone="neutral" label="Included credits" value={cost(c.includedMicros)} />
        <StatusItem tone="neutral" label="Paid" value={cost(c.paidMicros)} />
        <StatusItem tone="neutral" label="Unattributed" value={cost(c.unknownMicros ?? null)} />
        <StatusItem tone="neutral" label="Provider report" value={view.reportedCents === null ? "Unknown" : cents(view.reportedCents)} />
        <StatusItem tone={held ? "info" : "neutral"} label="On hold" value={cents(held)} />
      </StatusList>
      <CardHelp>
        {c.supervised
          ? c.supervised.reporting
            ? "Workspace costs every five hours · " + c.reportStatus
            : "Workspace costs disconnected"
          : "Simulated credits and payments · " + (c.reportStatus ?? "Offline report")}
        {c.through != null ? " · Through " + new Date(c.through).toLocaleString() : ""}
      </CardHelp>
      <ProgressBar
        label="Budget used and held against stop threshold"
        value={Math.min(counted, view.stopCents)}
        max={view.stopCents}
        tone={view.exhausted ? "warning" : "info"}
      />
      <CardHelp>
        {cents(counted)} counted · Stop at {cents(view.stopCents)} · {cents(c.monthlyCents)} monthly budget
      </CardHelp>
      <Actions>
        <Button size="sm" subject={JSON.stringify(pause)} disabled={session.busy || (session.stale && view.ownerPaused)} onClick={() => session.change(pause)}>
          {view.ownerPaused ? "Lift my pause" : "Pause spending"}
        </Button>
      </Actions>
      {reason && <Notice tone="warning">{reason}</Notice>}
    </div>
  );
}

function Turn({ turn }: { turn: ClaudeView["turns"][number] }) {
  const receipt = turn.measurement;
  return (
    <article className="claude-exchange">
      <div className="claude-prompt">
        <span className="sr-only">You · </span>
        {turn.prompt}
      </div>
      <Identity agent="claude-agent" title="Claude Agent" />
      {turn.text && <Markdown text={turn.text} />}
      {turn.status === "partial" && <Badge tone="warning">Partial reply</Badge>}
      {turn.status === "failed" && <Badge tone="warning">Failed</Badge>}
      {turn.status === "cancelled" && <Badge>Cancelled</Badge>}
      {receipt ? (
        <CardHelp>
          {receipt.model} · {number(receipt.input)} input tokens · {number(receipt.output)} output tokens · {cost(receipt.micros)} estimated ·{" "}
          {receipt.provisional ? "Provisional" : "Settlement pending"}
        </CardHelp>
      ) : (
        turn.status && turn.status !== "running" && turn.status !== "approval" && <CardHelp>Usage unknown</CardHelp>
      )}
    </article>
  );
}

const examples = [
  { id: "Format a delivery plan", label: "Formatted answer", help: "See a table, formula and code block." },
  { id: "Read notes.txt", label: "Read notes.txt", help: "Preview the approval for a file read." },
  { id: "Edit notes.txt: Updated the project outline.", label: "Edit notes.txt", help: "Review a proposed change before applying it." },
  { id: "Long reply", label: "Long reply", help: "Reach a reply limit and try Continue." },
  { id: "Slow reply", label: "Slow reply", help: "Watch the answer stream and try Cancel prompt." },
];

export function ClaudeConversation({ view, session, conversation: c, back, settingsOpen }: Props & { back: () => void; settingsOpen: boolean }) {
  const [drafts, setDrafts] = useState<Map<string, string>>(() => new Map());
  const [panel, openPanel] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const transcript = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const approvalBox = useRef<HTMLDivElement>(null);
  const { revision, turns, approval, status } = view;
  const running = status === "running" || status === "approval";
  const locked = session.busy || session.stale;
  const reason = holdReason(view);
  const blocked = locked || !!reason;
  const last = turns.at(-1);
  const current = c.id;
  const draft = drafts.get(current) ?? "";
  const prompt: ClaudeAction = { action: "prompt", text: draft, revision };
  const next: ClaudeAction = { action: "continue", revision };
  const fresh: ClaudeAction = { action: "new", revision };
  const cancel: ClaudeAction = { action: "cancel", revision };
  const select = (id: string): ClaudeAction => ({ action: "select", revision, id });
  const invalid = !!draft && !validPrompt(draft);
  const update = (text: string) => setDrafts((previous) => new Map(previous).set(current, text));
  const submit = async () => {
    if (blocked || running || !validPrompt(draft)) return;
    following.current = true;
    if (await session.change(prompt)) {
      setDrafts((previous) => {
        if (previous.get(current) !== draft) return previous;
        const copy = new Map(previous);
        copy.delete(current);
        return copy;
      });
    }
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: changing conversations resets focus
  useLayoutEffect(() => {
    if (settingsOpen || panel) return;
    if (approval?.id) approvalBox.current?.focus();
    else input.current?.focus({ preventScroll: true });
  }, [approval?.id, settingsOpen, panel, current]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a different conversation starts at its latest turn
  useLayoutEffect(() => {
    following.current = true;
  }, [current]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: follow new streamed text unless the owner scrolled away
  useLayoutEffect(() => {
    const box = transcript.current;
    if (box && following.current) box.scrollTop = box.scrollHeight;
  }, [current, last?.text, turns.length, status]);

  const project = (
    <div className="ui-stack">
      <SettingsGroup id="claude-project" title={c.supervised ? "Workspace" : "Offline project"} help={c.project}>
        <CardHelp>Read and edit only with your approval. Keep private information and credentials out of prompts.</CardHelp>
        <Disclosure summary="Project files" meta={c.files.length}>
          {c.files.length ? (
            c.files.map((file) => (
              <div key={file}>
                <code>{file}</code>
              </div>
            ))
          ) : (
            <CardHelp>No files available.</CardHelp>
          )}
        </Disclosure>
      </SettingsGroup>
      <SettingsGroup id="claude-budget" title="Monitored Budget" help={view.account}>
        <ConversationSpending view={view} conversation={c} session={session} />
      </SettingsGroup>
    </div>
  );

  return (
    <main className="workspaceRoot" aria-label="Claude Agent conversation">
      <div className="claude-workspace">
        <div className="claude-chat">
          <header className="claude-bar">
            <Actions>
              <Button icon={<ChevronLeftIcon />} variant="quiet" size="sm" onClick={back}>
                {c.supervised ? "Close" : "Workspace"}
              </Button>
              <Identity agent="claude-agent" title="Claude Agent" />
              <Badge>{c.supervised ? (c.supervised.rehearsal ? "Rehearsal" : "Sonnet 4.6 · API") : "Offline"}</Badge>
            </Actions>
            <div className="claude-panel-button">
              <Button size="sm" onClick={() => openPanel(true)}>
                Project &amp; budget
              </Button>
            </div>
            <div className="claude-switcher">
              <Select
                aria-label="Switch conversation"
                value={current}
                disabled={locked || running}
                onChange={(e) => void session.change(select(e.target.value))}
              >
                {c.sessions.map((thread, i) => (
                  <option value={thread.id} key={thread.id}>
                    {thread.title || "Untitled conversation"} · {i + 1}
                  </option>
                ))}
              </Select>
              <Button icon={<PlusIcon />} subject={JSON.stringify(fresh)} disabled={locked || running} onClick={() => session.change(fresh)}>
                New conversation
              </Button>
            </div>
          </header>
          <div
            className="claude-feed"
            ref={transcript}
            onScroll={(e) => {
              const node = e.currentTarget;
              following.current = node.scrollHeight - node.clientHeight - node.scrollTop < 40;
            }}
          >
            <div className="claude-column">
              {!turns.length && (
                <div className="claude-welcome">
                  {c.supervised ? (
                    <>
                      <h2>Message Claude Agent</h2>
                      <CardHelp>
                        {c.supervised.rehearsal
                          ? "Local responses and simulated charges."
                          : "Recent exchanges are included. Each paid prompt needs confirmation."}{" "}
                        Only the private notes.txt scratchpad is available with your permission.
                      </CardHelp>
                    </>
                  ) : (
                    <>
                      <h2>Ask about your offline project</h2>
                      <CardHelp>Type a prompt or try an example. Replies and costs are simulated. Tools ask before reading or editing a file.</CardHelp>
                      <Actions>
                        {examples.map((example) => (
                          <Button
                            key={example.id}
                            disabled={!!draft}
                            onClick={() => {
                              update(example.id);
                              input.current?.focus();
                            }}
                          >
                            {example.label}
                          </Button>
                        ))}
                      </Actions>
                    </>
                  )}
                </div>
              )}
              {turns.map((turn, index) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: the host appends turns within each conversation
                <Turn key={current + ":" + index} turn={turn} />
              ))}
            </div>
          </div>
          <div className="claude-footer">
            <div className="claude-column ui-stack">
              {session.stale && (
                <Notice tone="warning" actions={<Button onClick={() => void session.read().catch(() => {})}>Check session</Button>}>
                  Conversation may be out of date.
                </Notice>
              )}
              {session.problem && <Notice tone="danger">{session.problem}</Notice>}
              {view.notice && <Notice tone={status === "failed" ? "danger" : "info"}>{view.notice}</Notice>}
              {reason && (
                <div className="claude-panel-button">
                  <FieldMessage tone="warning">{reason}</FieldMessage>
                </div>
              )}
              {approval && status === "approval" && (
                <div tabIndex={-1} ref={approvalBox}>
                  <Notice title="Allow this tool once?" tone="warning">
                    {c.supervised && !c.supervised.rehearsal && (
                      <CardHelp>Allowing this operation sends its result to Anthropic. An edit changes your private notes.</CardHelp>
                    )}
                    <div className="claude-tool-request">{approval.description}</div>
                    <CardHelp>Expires at {new Date(approval.expires).toLocaleTimeString()}</CardHelp>
                  </Notice>
                </div>
              )}
              <Actions>
                {running && <span role="status">{approval ? "Needs approval" : last?.text ? "Receiving reply…" : "Waiting for Claude Agent…"}</span>}
                {approval &&
                  status === "approval" &&
                  [true, false].map((allow) => {
                    const decision: ClaudeAction = { action: "decide", revision, id: approval.id, allow };
                    return (
                      <Button
                        variant={allow ? "primary" : "secondary"}
                        key={String(allow)}
                        subject={JSON.stringify(decision)}
                        disabled={locked || Date.now() >= approval.expires || (allow && blocked)}
                        onClick={() => {
                          if (Date.now() < approval.expires) void session.change(decision);
                        }}
                      >
                        {allow ? "Allow once" : "Deny"}
                      </Button>
                    );
                  })}
                {running && (
                  <Button disabled={session.busy} subject={JSON.stringify(cancel)} onClick={() => session.change(cancel)}>
                    Cancel prompt
                  </Button>
                )}
                {c.canContinue && !running && (
                  <Button
                    disabled={blocked}
                    subject={JSON.stringify(next)}
                    onClick={() => {
                      following.current = true;
                      void session.change(next);
                    }}
                  >
                    Continue
                  </Button>
                )}
                <span className="ui-row-help">
                  Adaptive limit · {number(c.maxOutput)} output tokens · {cost(view.estimatedMicros)} estimated
                </span>
              </Actions>
              <Composer
                ref={input}
                label="Message Claude Agent"
                value={draft}
                onChange={update}
                placeholder="Message Claude Agent"
                held={blocked || running || invalid}
                subject={JSON.stringify(prompt)}
                onSend={() => void submit()}
                tools={
                  !c.supervised && (
                    <Menu
                      label="Try an example"
                      disabled={!!draft}
                      items={examples}
                      up
                      onChoose={(text) => {
                        update(text);
                        input.current?.focus();
                      }}
                      size="sm"
                      variant="quiet"
                    >
                      Examples
                    </Menu>
                  )
                }
                status={
                  invalid ? (
                    <FieldMessage>Use up to 8,000 characters without keys or hidden control characters.</FieldMessage>
                  ) : (
                    <span>
                      {draft.length.toLocaleString("en-US")} / 8,000 ·{" "}
                      {c.supervised && !c.supervised.rehearsal ? "Confirmation required" : "Offline only · No live spending"}
                    </span>
                  )
                }
              />
            </div>
          </div>
        </div>
        <aside className="claude-inspector" aria-label="Project and spending">
          {!panel && project}
        </aside>
      </div>
      <Dialog side open={panel} suspended={settingsOpen} title="Project and budget" onClose={() => openPanel(false)}>
        {project}
      </Dialog>
    </main>
  );
}
