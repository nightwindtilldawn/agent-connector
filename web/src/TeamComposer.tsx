// The Team room's composer: the owner writes to the leader that stands now, without leaving the page. A message goes
// through the app's own delivery into that session's conversation (api.reply, the route its own composer uses), and is
// followed until the session took it. It is only ever a message: a run is started, and a plan approved, by their own
// controls, and the line under the field says so.
import { type ReactNode, type RefObject, useCallback, useEffect, useRef, useState } from "react";
import { api } from "./api.ts";
import type { TeamPageData } from "./team-contract.ts";
import { followed, quickPrompts, readSent, type Recipient, type SentEvent, type SentMessage, sentNote, sentStep, writeSent } from "./team-room.ts";
import { arriveAt } from "./team-jump.ts";
import { PressButton } from "./TeamParts.tsx";
import { Composer, Menu } from "./ui/index.ts";

const kept = (): Storage | undefined => {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
};
let made = 0;

/**
 * What the owner sent from this page for one project, kept by this browser, and the way to send more. `off`: the
 * page shows made-up data, so nothing is sent or kept. `arrived` is told when a message reached its session, so the
 * page reads the conversation again.
 */
export function useSent(project: string, off: boolean, arrived: () => void) {
  const [sent, setSent] = useState<SentMessage[]>(() => (off ? [] : readSent(kept(), project)));
  const apply = useCallback(
    (e: SentEvent) =>
      setSent((before) => {
        const next = sentStep(before, e);
        if (!off) writeSent(kept(), project, next);
        return next;
      }),
    [off, project],
  );
  const waiting = followed(sent, Date.now())
    .map((m) => `${m.session}|${m.id}`)
    .join(",");
  const told = useRef(arrived);
  told.current = arrived;
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(async () => {
      for (const each of waiting.split(",")) {
        const [session, id] = each.split("|");
        try {
          const status = await api.replyStatus(session, id);
          apply({ type: "status", id, state: status.state, reason: status.reason });
          if (status.state === "started") told.current();
        } catch {
          // One missed check is a blip. A message nothing answers for stops being followed by its age (followed).
        }
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [waiting, apply]);
  const send = useCallback(
    async (session: string, text: string): Promise<boolean> => {
      const local = `local:${Date.now()}:${++made}`;
      apply({ type: "send", local, session, text, at: Date.now() });
      if (off) {
        apply({ type: "failed", local, reason: "This page shows made-up data. Nothing is sent." });
        return false;
      }
      try {
        const { id } = await api.reply(session, text);
        apply({ type: "accepted", local, id });
        return true;
      } catch (error) {
        apply({
          type: "failed",
          local,
          reason: error instanceof Error && error.message ? error.message : "Agent Connector didn't answer. It may not have been sent.",
        });
        return false;
      }
    },
    [apply, off],
  );
  const dismiss = useCallback((id: string) => apply({ type: "dismiss", id }), [apply]);
  return { sent, send, dismiss };
}

export function TeamComposer({
  data,
  to,
  sent,
  send,
  draft,
  setDraft,
  note,
  onFix,
  field,
}: {
  data: TeamPageData;
  to: Recipient;
  sent: readonly SentMessage[];
  send: (session: string, text: string) => Promise<boolean>;
  /** What is typed and not sent. The page keeps it while the owner is somewhere else. */
  draft: string;
  setDraft: (text: string | undefined) => void;
  /** What else the owner can do from here, said under the field: start a run, look at the plan that waits. */
  note: ReactNode;
  /** Does what would let a message be written: opens the leader's choice, or the session's own conversation. */
  onFix: (fix: "choose-leader" | "open-session") => void;
  field: RefObject<HTMLTextAreaElement | null>;
}) {
  const busy = sent.some((m) => m.state === "sending");
  const last = sent.at(-1);
  const short = to.name.split(" · ")[0];
  const submit = async () => {
    if (!to.session || to.blocked) return;
    const text = draft.trim();
    setDraft(undefined);
    // A message that wasn't sent stays in the feed with its reason, where it can be sent again or taken back to edit.
    await send(to.session, text);
  };
  return (
    <Composer
      ref={field}
      label={to.blocked ? "Message the leader" : `Message ${to.name}`}
      placeholder={to.blocked ? "Choose a leader to write to…" : `Message ${short} about your team…`}
      value={draft}
      onChange={(v) => setDraft(v || undefined)}
      onSend={submit}
      disabled={to.blocked !== null}
      busy={busy}
      tools={
        <>
          <Menu
            label="Quick prompts"
            variant="quiet"
            size="sm"
            up
            disabled={to.blocked !== null}
            items={quickPrompts(data).map((p) => ({ id: p.id, label: p.label }))}
            onChoose={(id) => {
              const prompt = quickPrompts(data).find((p) => p.id === id);
              if (!prompt) return;
              setDraft(draft.trim() ? `${draft.trimEnd()}\n${prompt.text}` : prompt.text);
              arriveAt(field.current);
            }}
          >
            Quick prompts
          </Menu>
          {!to.blocked && <span className="team-compose-to">To the leader · {to.name}</span>}
        </>
      }
      status={
        to.blocked ? (
          <span className="team-compose-note" role="status">
            {to.blocked.why}
            {to.blocked.fix && (
              <PressButton size="sm" variant="quiet" subject={to.blocked.fix} onPress={() => to.blocked?.fix && onFix(to.blocked.fix)}>
                {to.blocked.fix === "choose-leader" ? "Choose a leader" : "Open its conversation"}
              </PressButton>
            )}
          </span>
        ) : (
          <span className="team-compose-note" role="status">
            {last && last.state !== "started" && Date.now() - last.at < 10 * 60_000 ? sentNote(last) : note}
          </span>
        )
      }
    />
  );
}
