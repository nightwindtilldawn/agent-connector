// The Team room's composer: the owner writes to the leader that stands now, without leaving the page. A message goes
// through the app's own delivery into that session's conversation (api.reply, the route its own composer uses), and is
// followed until the session took it. It is only ever a message: a run is started, and a plan approved, by their own
// controls, and the line under the field says so. How a message stands is said under it in the feed, and not here,
// where it took the place of that line; here it is only announced to a screen reader.
//
// The record of what was sent isn't this component's: it is the store's (web/src/team-sent.ts), which goes on when
// the room is taken off the page. A message sent just before the owner went elsewhere gets its answer recorded, and
// the composer that is drawn next reads how it stands.
import { type ReactNode, type RefObject, useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { api } from "./api.ts";
import { type Addressed, type AddressOption, findOptions, optionLine } from "./team-address.ts";
import type { TeamPageData } from "./team-contract.ts";
import {
  agentOfSession,
  briefly,
  followed,
  type Outgoing,
  outgoingAs,
  quickPrompts,
  type Recipient,
  SENT_KEY,
  type SentMessage,
  sendOn,
  sentNote,
  undelivered,
  sentStep,
} from "./team-room.ts";
import { sessionParts, streamName } from "./team-view.ts";
import { sentStore } from "./team-sent.ts";
import { room } from "./team-window.ts";
import { arriveAt } from "./team-jump.ts";
import { PressButton, SessionName } from "./TeamParts.tsx";
import { shortIds } from "./short-ids.ts";
import { Avatar, Badge, Composer, Dialog, EmptyState, ListIcon, ListRow, Menu, Notice, TextField } from "./ui/index.ts";

const kept = (): Storage | undefined => {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
};
let made = 0;
/**
 * This page's one record of what was sent, for every project: the app's own delivery, and this browser's storage. A
 * message the engine refused because its session no longer leads makes the room read the team again.
 */
const store = sentStore({ storage: kept, reply: api.reply, status: api.replyStatus, outdated: room.outdated });
// The browser's record is every window's. When another one records something, this one shows it: a message that
// wasn't sent there is here as well, and one that was taken out there is gone here.
if (typeof window !== "undefined")
  window.addEventListener("storage", (e) => {
    if (e.key === null || e.key === SENT_KEY) store.refresh();
  });
const NOTHING: readonly SentMessage[] = [];

/**
 * What the owner sent from this page for one project, kept by this browser, and the way to send more. `off`: the
 * page shows made-up data, so nothing is sent or kept. `arrived` is told when a message reached its session, so the
 * page reads the conversation again.
 */
export function useSent(project: string, off: boolean, arrived: () => void) {
  const recorded = useSyncExternalStore(
    store.subscribe,
    () => (off ? NOTHING : store.read(project)),
    () => NOTHING,
  );
  // Made-up data: what is "sent" is shown for the visit, with why nothing was.
  const [pretend, setPretend] = useState<SentMessage[]>([]);
  const sent = off ? pretend : recorded;
  const follows = !off && followed(sent).length > 0;
  const told = useRef(arrived);
  told.current = arrived;
  useEffect(() => {
    if (!follows) return;
    let here = true;
    // Asked at once too: a message may have waited while the room was off the page.
    const ask = async () => {
      if ((await store.check(project)) && here) told.current();
    };
    ask();
    const timer = setInterval(ask, 1000);
    return () => {
      here = false;
      clearInterval(timer);
    };
  }, [follows, project]);
  const send = useCallback(
    async (message: Outgoing): Promise<boolean> => {
      if (!off) return store.send(project, message);
      const { session, text } = message;
      const local = `local:${Date.now()}:${++made}`;
      setPretend((before) =>
        sentStep(sentStep(before, { type: "send", local, session, text, stream: message.stream, direct: message.direct, from: message.from, at: Date.now() }), {
          type: "failed",
          local,
          reason: "This page shows made-up data. Nothing is sent.",
        }),
      );
      return false;
    },
    [off, project],
  );
  const dismiss = useCallback(
    (id: string) => (off ? setPretend((before) => sentStep(before, { type: "dismiss", id })) : store.dismiss(project, id)),
    [off, project],
  );
  return { sent, send, dismiss };
}

/**
 * The one way to change who a message goes to: the sessions of what is shown that can be written to now, with a search
 * over them. Choosing one closes it, and sends nothing. A session that can't be written to isn't offered.
 */
function RecipientPicker({
  open,
  scope,
  options,
  current,
  why,
  onChoose,
  onClose,
}: {
  open: boolean;
  /** What is shown, in the page's words. */
  scope: string;
  options: readonly AddressOption[];
  current: string | null;
  /** Why the recipient has to be picked again, or null. */
  why: string | null;
  onChoose: (option: AddressOption) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const offered = options.filter((o) => o.unavailable === null);
  const found = findOptions(offered, query);
  // Before anything is searched for, the session the message goes to now is the first row: it is in view as the list opens.
  const listed = query.trim() ? found : [...found.filter((o) => o.session === current), ...found.filter((o) => o.session !== current)];
  const shown = listed.slice(0, PICK_SHOWN);
  return (
    <Dialog
      open={open}
      title="Choose recipient"
      onClose={onClose}
      footer={
        <PressButton subject="recipient-cancel" onPress={onClose}>
          Cancel
        </PressButton>
      }
    >
      <div className="ui-stack">
        <p className="team-meta">{scope} · Only the session you choose receives the message.</p>
        {why && (
          <Notice tone="warning" live={false}>
            {why} Your draft is saved.
          </Notice>
        )}
        {offered.length > PICK_SEARCH_FROM && (
          <TextField label="Search sessions" type="search" placeholder="Name, agent, role or id" value={query} onChange={(e) => setQuery(e.target.value)} />
        )}
        {found.length === 0 ? (
          <EmptyState>{offered.length === 0 ? "No session here can be written to now." : "No session matches."}</EmptyState>
        ) : (
          <ul className="team-pick" aria-label="Sessions">
            {shown.map((o) => (
              <li key={o.session}>
                <ListRow
                  mark={<Avatar size="sm" agent={o.agent} />}
                  label={<SessionName label={o.label} mark={o.mark} />}
                  help={optionLine(o)}
                  title={`${o.label}\n${o.session}`}
                  selected={o.session === current}
                  onSelect={() => onChoose(o)}
                />
              </li>
            ))}
          </ul>
        )}
        {found.length > shown.length && (
          <p className="team-meta">
            {shown.length} of {found.length} sessions shown. Search to find another.
          </p>
        )}
      </div>
    </Dialog>
  );
}
/** From this many sessions on, the picker has a search; and the most rows it draws at once. */
const PICK_SEARCH_FROM = 5;
const PICK_SHOWN = 50;
const NOBODY_ELSE: Pick<Addressed, "options" | "option" | "why"> = { options: [], option: null, why: null };

export function TeamComposer({
  data,
  to,
  toNow,
  addressed = NOBODY_ELSE,
  onChoose = () => {},
  sent,
  send,
  draft,
  setDraft,
  note,
  shortRoom = false,
  startRun,
  onFix,
  field,
}: {
  data: TeamPageData;
  /** Who a message goes to and as what, as the page shows it now. A press sends this, or nothing. */
  to: Recipient;
  /** The same at the moment of a press, which can be later than the drawing: how current the room is, is asked then, and only ever refuses. */
  toNow: () => Recipient;
  /**
   * The same recipient with who else could be chosen here, and why it is the one (web/src/team-address.ts). Left out
   * where nobody else can be chosen: the recipient is still named, and there is nothing to change it to.
   */
  addressed?: Pick<Addressed, "options" | "option" | "why">;
  /** The owner picked this session for what is shown. Nothing is sent by it. */
  onChoose?: (option: AddressOption) => void;
  sent: readonly SentMessage[];
  send: (message: Outgoing) => Promise<boolean>;
  /** What is typed and not sent. The page keeps it while the owner is somewhere else. */
  draft: string;
  setDraft: (text: string | undefined) => void;
  /** What a message is and isn't, said under the field, with what else the owner can do from here. */
  note: ReactNode;
  /** The room is short: that is only read aloud then, and what keeps a message from being sent is still shown, in a line. */
  shortRoom?: boolean;
  /** Opens the form that starts a run, with what is typed as its goal. Left out while a run is open: there is one at a time. */
  startRun?: () => void;
  /** Does what would let a message be written: opens the leader's choice or the session's own conversation, or reads the team again. */
  onFix: (fix: "choose-leader" | "open-session" | "refresh") => void;
  field: RefObject<HTMLTextAreaElement | null>;
}) {
  // Only a message this page is sending now is `sending`: one an earlier page left so is settled when it is read.
  const busy = sent.some((m) => m.state === "sending");
  const last = sent.findLast((m) => m.stream === to.stream);
  const short = to.name.split(" · ")[0];
  const [picking, setPicking] = useState(false);
  const { option } = addressed;
  const parts = to.session === null ? null : sessionParts(data, to.session);
  // Its role and its place. Where the page picked it among several that is said beside them, in a mark that is never
  // cut: a message never goes to a session the owner didn't see named.
  const line = option ? optionLine(option) : to.session === null ? "No automatic recipient" : "";
  const suggested = option !== null && option !== undefined && addressed.why === "suggested";
  // The start of the session's own id is always in the row: two sessions can read the same, and this one can't.
  const mark = parts === null || to.session === null ? null : (parts.mark ?? shortIds([to.session])(to.session));
  const pick = to.held?.choose === true || (to.session === null && to.blocked === null);
  const submit = async () => {
    // What goes out is what this drawing shows, which is what the press began with (`sendOn`): who leads, in which
    // run, and the words. Nothing of it is made anew at the release. What stands then only refuses: data that isn't
    // current, another leader, another run. The message says as what its session is written to, and the engine
    // refuses it if that isn't so when it arrives.
    const go = outgoingAs(to, toNow(), draft);
    if (!go) return;
    setDraft(undefined);
    // A message that wasn't sent stays in the feed with its reason, where it can be sent again or taken back to edit.
    await send(go);
  };
  return (
    <>
      <RecipientPicker
        open={picking}
        // What is offered is what the line over the list names: inside a workstream, every session of that workstream.
        scope={to.stream ? streamName(data, to.stream) : (to.from ?? "Team")}
        options={addressed.options}
        current={to.session}
        why={to.held?.choose ? to.held.why : null}
        onClose={() => setPicking(false)}
        onChoose={(chosen) => {
          setPicking(false);
          onChoose(chosen);
          arriveAt(field.current);
        }}
      />
      <Composer
        ref={field}
        label={to.blocked ? "Message the leader" : to.session === null ? "Message" : `Message ${to.name}`}
        placeholder={
          to.blocked
            ? "Choose a leader to write to…"
            : to.session === null
              ? "Write a draft…"
              : to.direct
                ? `Message ${short}…`
                : to.stream
                  ? `Message ${short} in ${streamName(data, to.stream)}…`
                  : `Message ${short} about your team…`
        }
        value={draft}
        onChange={(v) => setDraft(v || undefined)}
        onSend={submit}
        subject={sendOn(to, draft)}
        disabled={to.blocked !== null}
        busy={busy}
        held={to.held !== null || to.session === null}
        action="Send"
        dense={shortRoom}
        to={
          <>
            <span className="team-to-label">To</span>
            <span className="team-compose-to" title={to.session === null ? undefined : `${to.name}\n${to.session}`}>
              {parts === null || to.session === null ? (
                <b>{to.blocked ? "Nobody" : "Choose one session"}</b>
              ) : (
                <span className="team-to-who">
                  <Avatar size="sm" agent={option?.agent ?? agentOfSession(data, to.session)} />
                  <SessionName label={parts.label} mark={mark} />
                </span>
              )}
              {line && <span className="team-to-line">{line}</span>}
              {suggested && <Badge>Suggested</Badge>}
            </span>
            <PressButton
              size="sm"
              variant={pick ? "primary" : "quiet"}
              aria-haspopup="dialog"
              disabled={!addressed.options.some((o) => o.unavailable === null)}
              subject={`recipient:${to.session}:${pick}`}
              onPress={() => setPicking(true)}
            >
              {to.session === null ? "Choose" : "Change"}
            </PressButton>
          </>
        }
        beside={
          startRun && (
            <PressButton subject="start" onPress={startRun}>
              Start a team run…
            </PressButton>
          )
        }
        tools={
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
            {/* In a room that is short and narrow the words give their place to the recipient: the list stands for them. */}
            <span className="team-prompts-mark" aria-hidden="true">
              <ListIcon />
            </span>
            <span className="team-prompts-word">Quick prompts</span>
          </Menu>
        }
        status={
          to.blocked ? (
            <span className="team-compose-note" role="status">
              {shortRoom ? briefly(to) : to.blocked.why}
              {(to.blocked.fix === "choose-leader" || to.blocked.fix === "open-session") && (
                <PressButton
                  size="sm"
                  variant="quiet"
                  subject={to.blocked.fix}
                  onPress={() => to.blocked?.fix && to.blocked.fix !== "choose-recipient" && onFix(to.blocked.fix)}
                >
                  {to.blocked.fix === "choose-leader" ? "Choose a leader" : "Open its conversation"}
                </PressButton>
              )}
            </span>
          ) : to.held ? (
            <span className="team-compose-note" data-tone={to.held.choose ? "warning" : undefined} role="status">
              {shortRoom && !to.held.choose ? briefly(to) : to.held.why}
              {to.held.retry && (
                <PressButton size="sm" variant="quiet" subject="refresh" onPress={() => onFix("refresh")}>
                  Try again
                </PressButton>
              )}
            </span>
          ) : (
            <>
              <span className={shortRoom ? "sr-only" : "team-compose-note"}>{note}</span>
              <span className="sr-only" role="status">
                {/* One that didn't go through says so by itself, in the feed. */}
                {last && !undelivered(last) && Date.now() - last.at < 10 * 60_000 ? sentNote(last) : ""}
              </span>
            </>
          )
        }
      />
    </>
  );
}
