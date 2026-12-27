// Something a session ran in the background, as one line of the conversation: what it was, how it went and when. It is
// nobody's message, so it names no author and stands apart from what the owner and the leader say. What its client's
// record says word for word is a press away, and is shown as it was written.
import { useState } from "react";
import { backgroundLine, type BackgroundLine } from "./background-task.ts";
import type { TeamPageData } from "./team-contract.ts";
import type { FeedItem } from "./team-room.ts";
import { clock, sessionName } from "./team-view.ts";
import { Actions, Dialog, Disclosure, DoneIcon, ErrorIcon, InfoIcon, StoppedIcon } from "./ui/index.ts";
import { PressButton } from "./TeamParts.tsx";

const MARKS: Record<BackgroundLine["tone"], typeof DoneIcon> = { success: DoneIcon, danger: ErrorIcon, warning: StoppedIcon, neutral: InfoIcon };

export function BackgroundRow({ data, item }: { data: TeamPageData; item: Extract<FeedItem, { kind: "background" }> }) {
  const [raw, setRaw] = useState(false);
  const { title, label, tone, says } = backgroundLine(item.event);
  const Mark = MARKS[tone];
  const whole = item.event.label && item.event.label !== label ? item.event.label : null;
  return (
    <>
      <Disclosure
        chevron="end"
        className="team-event"
        summary={
          <>
            <Mark className={`team-event-mark team-event-mark--${tone}`} />
            <b>{title}</b>
            {label && <span className="team-event-label">· {label}</span>}
            <time dateTime={new Date(item.at).toISOString()}>{clock(item.at)}</time>
          </>
        }
      >
        <p>{says}</p>
        {whole && <p>Its name in full: {whole}</p>}
        <p>Reported to {sessionName(data, item.session)} by its own client.</p>
        <Actions>
          <PressButton size="sm" variant="quiet" subject={`raw:${item.id}`} onPress={() => setRaw(true)}>
            View raw notification
          </PressButton>
        </Actions>
      </Disclosure>
      <Dialog open={raw} wide title="Raw notification" onClose={() => setRaw(false)}>
        <p className="team-meta">The record as {sessionName(data, item.session)}'s client wrote it.</p>
        <pre className="team-raw">{item.text}</pre>
      </Dialog>
    </>
  );
}
