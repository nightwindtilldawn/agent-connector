// The Team page's "Activity" (docs/team-conversation.md): what the owner sent from what is shown, each with a receipt
// that says which one session it went to, and what the project's coordinator did there without the owner pressing
// anything. It reads the browser's record of sent messages (web/src/team-sent.ts) and the acts the engine listed, and
// changes nothing: no message is sent, sent again or taken back from here.
import { type ReactNode, useState } from "react";
import type { TeamView } from "./team-address.ts";
import type { TeamPageData } from "./team-contract.ts";
import { actSaid, type Names } from "./team-coordinator-view.ts";
import { ACTIVITY_PAGE, type ActivityKind, activityRows, actsIn, receiptOf, sentIn } from "./team-receipt.ts";
import { agentOfSession, type SentMessage, undelivered } from "./team-room.ts";
import { clock, sessionName, sessionOf, sessionParts, streamName, when } from "./team-view.ts";
import { PressButton, Said, SessionName } from "./TeamParts.tsx";
import { Avatar, Badge, CardHelp, Dialog, EmptyState, Segmented } from "./ui/index.ts";

const Fact = ({ name, children }: { name: string; children: ReactNode }) => (
  <div>
    <dt>{name}</dt>
    <dd>{children}</dd>
  </div>
);

/** The session's own id, without its agent: what tells two sessions of one name apart for good. */
const idOf = (session: string) => session.slice(session.indexOf(":") + 1);

/**
 * One sent message's receipt: the one session it was written to and as what, from where and when, how its delivery
 * stands and the id the engine gave it. Closing it gives the focus back to what opened it.
 */
export function ReceiptDialog({
  data,
  message: m,
  onClose,
  openSession,
}: {
  data: TeamPageData;
  message: SentMessage;
  onClose: () => void;
  /** Opens the recipient's own conversation. Left out where the page shows made-up data. */
  openSession?: (session: string) => void;
}) {
  const receipt = receiptOf(m, (id) => streamName(data, id));
  const { label, mark } = sessionParts(data, m.session);
  const known = sessionOf(data, m.session);
  return (
    <Dialog
      open
      title="Delivery receipt"
      onClose={onClose}
      footer={
        <>
          {openSession && (
            <PressButton
              subject={`receipt-open:${m.session}`}
              onPress={() => {
                onClose();
                openSession(m.session);
              }}
            >
              Open session
            </PressButton>
          )}
          <PressButton variant="primary" subject="receipt-close" onPress={onClose}>
            Done
          </PressButton>
        </>
      }
    >
      <div className="ui-stack team-receipt">
        <p className="team-receipt-reach">
          <Badge tone={receipt.tone} icon>
            {receipt.state}
          </Badge>
          <strong>{receipt.reach}</strong>
        </p>
        <dl className="team-facts">
          <Fact name="To">
            <span className="team-receipt-to">
              <Avatar size="sm" agent={known?.agent ?? agentOfSession(data, m.session)} />
              <SessionName label={label} mark={mark} />
            </span>
          </Fact>
          <Fact name="Agent">{known?.agentName ?? "Not listed in this project now"}</Fact>
          <Fact name="Written to">{receipt.as}</Fact>
          {receipt.part && <Fact name="Named then as">{receipt.part}</Fact>}
          <Fact name="Workstream">{receipt.where}</Fact>
          <Fact name="Sent">
            <time dateTime={new Date(m.at).toISOString()}>{when(m.at)}</time>
            {m.from ? ` · from ${m.from}` : ""}
          </Fact>
          {undelivered(m) && m.reason && <Fact name="Why">{m.reason}</Fact>}
          <Fact name="Session id">
            <code>{idOf(m.session)}</code>
          </Fact>
          <Fact name="Delivery id">{receipt.delivery ? <code>{receipt.delivery}</code> : "None. Agent Connector took no delivery."}</Fact>
        </dl>
        <blockquote className="team-receipt-text">{m.text}</blockquote>
        <CardHelp>From this browser's record of what you sent. A message goes to one session, and this is the one it named.</CardHelp>
      </div>
    </Dialog>
  );
}

const KINDS: ReadonlyArray<readonly [ActivityKind, string]> = [
  ["all", "All"],
  ["sent", "Sent by you"],
  ["automatic", "Automatic"],
];

export function TeamActivity({
  data,
  view,
  sent,
  names,
  openSession,
}: {
  data: TeamPageData;
  /** What is shown: the activity listed is that view's. */
  view: TeamView;
  /** The project's record of what the owner sent, as the browser keeps it. */
  sent: readonly SentMessage[];
  names: Names;
  openSession?: (session: string) => void;
}) {
  const [kind, setKind] = useState<ActivityKind>("all");
  const [shown, setShown] = useState(ACTIVITY_PAGE);
  const [receipt, setReceipt] = useState<string | null>(null);
  const mine = sentIn(sent, view);
  const coordination = data.coordination ?? null;
  const acts = actsIn(coordination?.acts ?? [], view, view.kind === "stream" ? (data.run?.id ?? null) : null);
  // The choice between them is drawn only where there are both.
  const both = mine.length > 0 && acts.length > 0;
  const rows = activityRows(mine, acts, both ? kind : "all");
  const open = receipt === null ? undefined : mine.find((m) => m.id === receipt);
  const more = view.kind === "all" ? (coordination?.moreActs ?? 0) : 0;
  return (
    <section className="team-activity" aria-label="Activity">
      {both && <Segmented label="Which activity" size="sm" value={kind} onChange={setKind} options={KINDS} />}
      {rows.length === 0 ? (
        <EmptyState>Nothing sent or done here yet.</EmptyState>
      ) : (
        <ul className="team-activity-list">
          {rows.slice(0, shown).map((row) =>
            row.kind === "sent" ? (
              <li key={row.key} data-kind="sent" data-state={row.message.state} className="team-activity-sent">
                <Avatar size="sm" agent={agentOfSession(data, row.message.session)} />
                <div className="team-activity-text" title={`${sessionName(data, row.message.session)}\n${row.message.session}`}>
                  <p className="team-activity-to">
                    <span>To</span>
                    <SessionName {...sessionParts(data, row.message.session)} />
                  </p>
                  <p className="team-meta">
                    {clock(row.at)} · {receiptOf(row.message, (id) => streamName(data, id)).state}
                    {row.message.from ? ` · from ${row.message.from}` : ""}
                  </p>
                  <p className="team-activity-words">{row.message.text}</p>
                </div>
                <PressButton size="sm" aria-haspopup="dialog" subject={`receipt:${row.message.id}`} onPress={() => setReceipt(row.message.id)}>
                  Receipt
                </PressButton>
              </li>
            ) : (
              // The same two columns as a sent message: who it is of, then what it says.
              <li key={row.key} data-kind="act" className="team-activity-act">
                <Avatar size="sm" agent={agentOfSession(data, row.act.session)} />
                <div className="team-activity-text">
                  <p>{actSaid(row.act, names)}</p>
                  <p className="team-meta">
                    {clock(row.at)} · {sessionName(data, row.act.session)} · Coordinator
                  </p>
                  <Said by={sessionName(data, row.act.session)}>{row.act.reason}</Said>
                </div>
              </li>
            ),
          )}
        </ul>
      )}
      {rows.length > shown && (
        <PressButton size="sm" variant="quiet" subject={`earlier:${shown}`} onPress={() => setShown(shown + ACTIVITY_PAGE)}>
          Show earlier
        </PressButton>
      )}
      {more > 0 && kind !== "sent" && (
        <CardHelp>
          {more} earlier coordinator {more === 1 ? "act isn't" : "acts aren't"} listed here.
        </CardHelp>
      )}
      {open && <ReceiptDialog data={data} message={open} onClose={() => setReceipt(null)} openSession={openSession} />}
    </section>
  );
}
