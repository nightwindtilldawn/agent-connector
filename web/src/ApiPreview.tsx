import { Markdown } from "./markdown.tsx";
import { useEffect, useRef, useState } from "react";
import type { PreviewView, PreviewCommand } from "../../src/api-routes/provider-catalog.ts";
import { apiProviders } from "../../src/api-routes/provider-catalog.ts";
import { textModels } from "../../src/api-routes/provider-models.ts";
import { AgentLogo } from "./AgentLogo.tsx";
import { ApiBudgetTotal } from "./ApiBudgetTotal.tsx";
import { dollars } from "./billing-draft.ts";
import { Actions, Badge, Button, Card, CardHelp, CardSection, Composer, Notice, Select, StatusItem, StatusList } from "./ui/index.ts";

type WithoutRevision<T> = T extends unknown ? Omit<T, "revision"> : never;
const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 6 });
const cost = (n: number) => usd.format(n / 1e6);
export function ApiPreview({ initial }: { initial: PreviewView }) {
  const [state, show] = useState(initial);
  const [text, edit] = useState("");
  const [error, fail] = useState("");
  const [busy, working] = useState(false);
  const following = useRef(true);
  const log = useRef<HTMLDivElement>(null);
  const pending = useRef<Promise<unknown> | null>(null);
  const profile = apiProviders.find((p) => p.id === state.provider)!;
  const gpt = state.supervised;
  const models = textModels.filter((m) => m.provider === state.provider);
  const { id, revision, running, ownerPaused, blocked, discrepancy, exhausted, reservedCents, turns } = state;
  const frozen = busy || running;
  const locked = frozen || !!text.trim();
  useEffect(() => {
    let current = true;
    const timer = setInterval(
      () => {
        if (pending.current || busy) return;
        pending.current = window
          .privateApiSetup!.preview(null)
          .then((v) => {
            if (!current) return;
            if (!v) throw Error();
            show(v);
          })
          .catch(() => {
            if (current) fail("Chat unavailable. Reopen the window to check saved turns.");
          })
          .finally(() => {
            pending.current = null;
          });
      },
      running ? 150 : 1700,
    );
    return () => {
      current = false;
      clearInterval(timer);
    };
  }, [running, busy]);
  useEffect(() => {
    following.current = true;
  }, [id, turns.length]);
  const tail = turns.at(-1)?.text;
  useEffect(() => {
    if (log.current && following.current) log.current.scrollTop = log.current.scrollHeight;
  }, [id, revision, tail]);
  async function send(input: WithoutRevision<PreviewCommand>) {
    if (busy) return;
    working(true);
    fail("");
    try {
      await pending.current;
      const next = await window.privateApiSetup!.preview({ ...input, revision });
      if (!next) throw Error();
      show(next);
      if (input.action === "prompt" && !next.declined) edit("");
    } catch {
      fail("Couldn’t confirm this action. Check the transcript, limits and message length before trying again.");
    } finally {
      working(false);
    }
  }
  const reason = discrepancy
    ? "Reported costs conflict or differ significantly from estimates. New prompts are paused."
    : ownerPaused
      ? "Paused by you."
      : running
        ? gpt
          ? "Waiting for GPT…"
          : "Waiting for a simulated reply…"
        : reservedCents
          ? "Unverified usage remains on hold."
          : exhausted
            ? "Budget stop reached."
            : blocked
              ? "No prompt allowance available."
              : undefined;
  return (
    <main className="api-key-editor ui-stack">
      <Card
        title={gpt ? "GPT chat" : profile.name + " chat"}
        mark={<AgentLogo agent={profile.agent} label={profile.name} size={28} />}
        status={<Badge>{gpt ? (gpt.rehearsal ? "Rehearsal" : "Supervised API") : "Offline"}</Badge>}
      >
        <CardHelp>
          {gpt
            ? (gpt.rehearsal ? "Offline check with simulated GPT replies." : "Confirm each paid request to OpenAI. Recent messages are included.") +
              " Changing models starts a new chat."
            : "Simulated replies and costs. Messages stay on this computer. Changing models starts a new chat."}
        </CardHelp>
        <div className="api-chat-select">
          <Select label="Model" value={state.model} disabled={locked} onChange={(e) => send({ action: "new", model: e.target.value })}>
            {models.map((m) => (
              <option key={m.id} value={m.id}>
                {m.id.replace(/-2026-03-17$/, "")}
              </option>
            ))}
          </Select>
          <Select label="Conversation" value={id} disabled={locked} onChange={(e) => send({ action: "select", id: e.target.value })}>
            {state.sessions.map((s) => (
              <option key={s.id} value={s.id}>
                {s.title}
              </option>
            ))}
          </Select>
        </div>
        {turns.length > 0 && (
          <div
            ref={log}
            onScroll={(e) => {
              const node = e.currentTarget;
              following.current = node.scrollHeight - node.clientHeight - node.scrollTop < 40;
            }}
            className="api-preview-log"
            role="log"
            aria-label="Conversation history"
          >
            {turns.map(({ prompt, text, measurement: m, status }, index) => (
              <CardSection key={id + index + prompt.length}>
                <div>
                  <strong>You</strong> · {prompt}
                </div>
                <div>
                  <strong>{profile.name}</strong>
                  {text ? <Markdown text={text} /> : status}
                  {text && ["failed", "cancelled", "partial"].includes(status) && (
                    <Badge tone="warning">{status === "partial" ? "Partial reply" : status === "failed" ? "Failed" : "Cancelled"}</Badge>
                  )}
                </div>
                {m && (
                  <CardHelp>
                    {m.input} in · {m.output} out · {m.cached === undefined ? "Cache unknown" : m.cached + " cached"} ·{" "}
                    {m.reasoning === undefined ? "Reasoning unknown" : m.reasoning + " reasoning"} · {cost(m.micros)} estimated
                    {!m.provisional ? " · Pending" : ""}
                  </CardHelp>
                )}
              </CardSection>
            ))}
          </div>
        )}
        {state.notice && <Notice tone="warning">{state.notice}</Notice>}
        {error && <Notice tone="danger">{error}</Notice>}
        <Composer
          label={"Message " + profile.name}
          value={text}
          action="Send"
          onChange={edit}
          subject={revision}
          placeholder="Write a message"
          onSend={() => send({ action: "prompt", text })}
          disabled={blocked || busy}
          held={text.length > 8000}
          status={text.length > 8000 ? "Limit 8,000 characters" : reason}
          hint="Enter to send · Shift+Enter for a new line"
        />
        <Actions>
          {running ? (
            <Button disabled={busy} onClick={() => send({ action: "cancel" })}>
              Cancel prompt
            </Button>
          ) : (
            <Button disabled={locked || !turns.length} onClick={() => send({ action: "new", model: state.model })}>
              New chat
            </Button>
          )}
          {state.canContinue && (
            <Button disabled={blocked || locked} onClick={() => send({ action: "continue" })}>
              Continue
            </Button>
          )}
          <Button
            disabled={busy || (ownerPaused && (running || discrepancy || exhausted || !!reservedCents))}
            onClick={() => send({ action: ownerPaused ? "resume" : "pause" })}
          >
            {ownerPaused ? "Resume" : "Pause"}
          </Button>
          <Button onClick={() => window.close()}>Close</Button>
        </Actions>
      </Card>
      <Card title={gpt && !gpt.rehearsal ? "Monitored budget" : "Simulated billing"} status={<Badge>USD</Badge>}>
        <StatusList wrap>
          <StatusItem
            tone="neutral"
            label="Estimated token cost"
            value={
              gpt && reservedCents && !running
                ? state.estimatedMicros
                  ? cost(state.estimatedMicros) + " + pending"
                  : "Usage unverified"
                : cost(state.estimatedMicros)
            }
          />
          <StatusItem
            tone="neutral"
            label={gpt ? "Project costs" : "Simulated report"}
            value={
              (state.reportedCents === null ? "" : "$" + dollars(state.reportedCents) + " · ") + (gpt && !gpt.reporting ? "Disconnected" : state.reportStatus)
            }
          />
          <StatusItem tone={reservedCents ? "info" : "neutral"} label="Budget on hold" value={"$" + dollars(reservedCents)} />
        </StatusList>
        <CardHelp>
          Up to ${dollars(state.taskCents)} held per prompt.{" "}
          {gpt ? (gpt.reporting ? "Closed UTC days checked every five hours while open." : "New usage stays estimated.") : "Reports update automatically."}{" "}
          {state.through !== null && "Covered through " + new Date(state.through).toLocaleString() + "."}
        </CardHelp>
        <ApiBudgetTotal view={state} monthlyCents={state.monthlyCents} />
      </Card>
    </main>
  );
}
