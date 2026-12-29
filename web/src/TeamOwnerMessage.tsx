// One message of the owner's in the conversation: its words, and under them one line that says when it was sent and how
// it stands. Whom it was written to, in which workstream, the rest about its delivery and what can be done with it open
// from that line, and stay that message's own when another session leads.
//
// The words are drawn as Markdown for reading only. What is copied, sent again, taken back, made a run's goal or matched
// to a line of the session's log is the text as the owner wrote it.
import { type ReactNode, useEffect, useState } from "react";
import { FoldedMarkdown } from "./markdown.tsx";
import { deliveryOf, elapsed } from "./team-activity.ts";
import { useNow } from "./team-clock.ts";
import type { TeamPageData } from "./team-contract.ts";
import { receiptOf } from "./team-receipt.ts";
import { type Again, type FeedItem, type Fresh, SENT_STATE, sendAgain, type SentMessage, sentNote, undelivered } from "./team-room.ts";
import { ReceiptDialog } from "./TeamActivity.tsx";
import { PressButton, PressIcon } from "./TeamParts.tsx";
import { clock, pressOn, sessionName, streamName } from "./team-view.ts";
import { Actions, Confirm, DeliveredIcon, Disclosure, FieldMessage, OpenIcon } from "./ui/index.ts";

/** The height a long message is shown to, in pixels, before "Show more". */
const SHOWN = 300;

/** How long ago a message was sent, while it waits. The one part of it that changes by itself. */
const Since = ({ at }: { at: number }) => <> Sent {elapsed(useNow() - at)} ago.</>;

/** Copies a message's own characters, and says so where it was pressed. */
function CopyText({ text }: { text: string }) {
  const [said, setSaid] = useState<string | null>(null);
  useEffect(() => {
    if (!said) return;
    const timer = setTimeout(() => setSaid(null), 2000);
    return () => clearTimeout(timer);
  }, [said]);
  return (
    <PressButton
      size="sm"
      variant="quiet"
      subject={text}
      onPress={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setSaid("Copied");
        } catch {
          setSaid("Couldn't copy"); // The clipboard isn't open to the page.
        }
      }}
    >
      <span role="status">{said ?? "Copy message"}</span>
    </PressButton>
  );
}

export interface MessageActions {
  /**
   * Sends a message that wasn't sent once more, to the session the button names, and takes one back into the composer.
   * `drawn`: what the button that was pressed said it does (`sendAgain`): what is sent is that, or nothing.
   */
  again?: (message: SentMessage, drawn: Again) => void;
  takeBack?: (message: SentMessage) => void;
  /**
   * Why a message's words can't be put into a draft now, or null where they can: the conversation it was written in
   * can't be shown any more, or a draft for another recipient waits where it would be edited (web/src/team-place.ts).
   * "Edit it" is offered only where it is null, and the reason is said in its place.
   */
  editWhy?: (message: SentMessage) => string | null;
  /** Takes a message of unknown outcome out of the feed: the owner saw that it arrived. */
  dismiss?: (message: SentMessage) => void;
  /** Opens the own conversation of whoever a message was written to. */
  openSession?: (session: string) => void;
  /** Opens the form that starts a run with a message's words as its goal. Left out while a run is open. */
  asGoal?: (text: string) => void;
  /** How current the page's data is: a message is sent again only by current data. */
  fresh?: Fresh;
}

export function OwnerMessage({
  data,
  item: i,
  newest,
  named,
  again,
  takeBack,
  editWhy = () => null,
  dismiss,
  openSession,
  asGoal,
  fresh = "current",
}: MessageActions & {
  data: TeamPageData;
  item: Extract<FeedItem, { kind: "owner" }>;
  newest: boolean;
  /** The conversation holds more than one workstream's messages, so each says which it was written in. */
  named: boolean;
}) {
  const sent = i.sent;
  const [receipt, setReceipt] = useState(false);
  const failed = sent ? undelivered(sent) : false;
  const note = sent ? sentNote(sent) : "";
  const stands = sent && deliveryOf(data, sent, newest, i.id);
  // Where sending it again would go, said on the button; or why it isn't offered.
  const resend = sent && failed ? sendAgain(data, sent, fresh) : null;
  // Why its words can't go back into a draft now. They stay here until they can.
  const noEdit = sent && failed && takeBack ? editWhy(sent) : null;
  // What a press on it, and the question it may ask first, are about: the message that would go out, whole,
  // in the project and the run that are shown. Either acts only while that is what it was when it began.
  const resendOn =
    sent && resend && resend.session !== null
      ? pressOn(data, ["again", sent.id, { session: resend.session, text: sent.text, stream: sent.stream, leading: resend.leading }, resend.direct ?? null])
      : "";
  const line = (
    <>
      <time dateTime={new Date(i.at).toISOString()}>{clock(i.at)}</time>
      {i.goal && " · Run goal"}
      {/* Said without opening anything once it isn't what the composer says: another session leads now. */}
      {i.to && i.to !== data.leader?.session && ` · to ${sessionName(data, i.to)}`}
      {named && i.stream && ` · ${streamName(data, i.stream)}`}
      {sent && (
        <span className="team-sent-state">
          {" · "}
          {SENT_STATE[sent.state]}
          {sent.state === "started" && <DeliveredIcon />}
        </span>
      )}
    </>
  );
  return (
    <li className={`team-line team-line--owner${newest ? " team-line--newest" : ""}`} data-state={sent?.state}>
      <span className="ui-visually-hidden">You wrote</span>
      <div className="team-bubble">
        <FoldedMarkdown text={i.text} max={SHOWN} />
      </div>
      {i.goal ? (
        <div className="team-meta team-sent">{line}</div>
      ) : (
        <Disclosure
          chevron="end"
          className="team-sent"
          summary={
            <>
              {line}
              <span className="ui-visually-hidden">. About this message</span>
            </>
          }
        >
          <dl className="team-facts">
            {i.to && (
              <Fact name="To">
                {sessionName(data, i.to)}
                {openSession && (
                  <PressIcon
                    size="sm"
                    label={`Open ${sessionName(data, i.to)}'s own conversation`}
                    icon={<OpenIcon />}
                    subject={i.to}
                    onPress={() => i.to && openSession(i.to)}
                  />
                )}
              </Fact>
            )}
            <Fact name="Workstream">
              {sent
                ? // Where it went, by the record of it: one written to a session as itself went into no workstream's conversation.
                  receiptOf(sent, (id) => streamName(data, id)).where
                : i.stream
                  ? streamName(data, i.stream)
                  : "None. It was written to the whole team's conversation."}
            </Fact>
            {sent && !failed && (
              <Fact name="Delivery">
                {stands ? stands.text : "Delivered."}
                {stands && stands.since !== null && <Since at={stands.since} />}
              </Fact>
            )}
          </dl>
          <Actions>
            <CopyText text={i.text} />
            {sent && (
              <PressButton size="sm" variant="quiet" aria-haspopup="dialog" subject={pressOn(data, ["receipt", sent.id])} onPress={() => setReceipt(true)}>
                Delivery receipt
              </PressButton>
            )}
            {!failed && asGoal && (
              <PressButton size="sm" variant="quiet" className="team-as-goal" subject={pressOn(data, ["goal", i.text])} onPress={() => asGoal(i.text)}>
                Use as run goal…
              </PressButton>
            )}
          </Actions>
        </Disclosure>
      )}
      {sent && failed && (
        <FieldMessage tone="danger" urgent>
          {/* Where the line above says the same to the eye, only what is read out at once says it again. */}
          {note.startsWith(`${SENT_STATE[sent.state]}: `) ? (
            <>
              <span className="ui-visually-hidden">{`${SENT_STATE[sent.state]}: `}</span>
              {sent.reason}
            </>
          ) : (
            note
          )}
        </FieldMessage>
      )}
      {resend && resend.session === null && <FieldMessage tone="info">{resend.why}</FieldMessage>}
      {noEdit !== null && <FieldMessage tone="info">{noEdit}</FieldMessage>}
      {sent && failed && (again || takeBack) && (
        <Actions align="end">
          {again &&
            resend &&
            resend.session !== null &&
            (resend.confirm === null ? (
              <PressButton size="sm" subject={resendOn} onPress={() => again(sent, resend)}>
                {resend.label}
              </PressButton>
            ) : (
              // It may have arrived: a second copy of an instruction is asked about before it is sent.
              <Confirm
                size="sm"
                label={resend.label}
                confirmLabel="Send it again"
                question={resend.confirm}
                subject={resendOn}
                onConfirm={() => again(sent, resend)}
              />
            ))}
          {dismiss && sent.state === "unknown" && (
            <PressButton size="sm" variant="quiet" subject={pressOn(data, ["dismiss", sent.id])} onPress={() => dismiss(sent)}>
              It arrived: remove this
            </PressButton>
          )}
          {takeBack && noEdit === null && (
            <PressButton size="sm" variant="quiet" subject={pressOn(data, ["back", sent.id, sent.text])} onPress={() => takeBack(sent)}>
              Edit it
            </PressButton>
          )}
        </Actions>
      )}
      {sent && receipt && <ReceiptDialog data={data} message={sent} onClose={() => setReceipt(false)} openSession={openSession} />}
    </li>
  );
}

const Fact = ({ name, children }: { name: string; children: ReactNode }) => (
  <div>
    <dt>{name}</dt>
    <dd>{children}</dd>
  </div>
);
