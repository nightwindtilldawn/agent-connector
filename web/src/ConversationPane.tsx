// The middle column for one session: the transcript and, at its end, the
// requests the agent waits on, in one scroll region; under it the bottom
// state (composer, or one line saying why there's none). Keyed by session, so
// switching starts fresh, except the scroll position: a session you'd scrolled
// up in opens where you left it.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api, type ConversationItem, type PendingRequest, type Session, type TurnChanges } from "./api.ts";
import { RequestCard } from "./RequestCard.tsx";
import { SessionFooter } from "./ReplyBox.tsx";
import { onGrew } from "./rich/grew.ts";
import { Transcript, type Disclosure } from "./Transcript.tsx";
import { viewTool, type Category } from "./toolView.ts";
import { useViewPrefs } from "./viewPrefs.ts";
import { Button, Notice } from "./ui/index.ts";

/** How close to the bottom (px) still counts as reading the latest. */
const NEAR_BOTTOM = 80;
const reducedMotion = () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;

/** Where each session was left: its scroll offset, unless it was at the bottom. */
const savedScroll = new Map<string, number | "bottom">();

const DOING: Record<Category, string> = {
  command: "Running command…",
  test: "Running tests…",
  edit: "Editing files…",
  read: "Reading files…",
  search: "Searching project…",
  browser: "Verifying in the browser…",
  web: "Looking things up…",
  mcp: "Using a tool…",
  question: "Waiting for your answer…",
  agent: "Running a subagent…",
  wait: "Waiting for output…",
  other: "Working…",
};

/**
 * What the agent is doing now, from its log: a call with no output yet names
 * its work; otherwise it's between steps (after your words, its own words, or
 * a call's output), which reads as thinking.
 */
function doing(items: ConversationItem[]): string {
  const last = items[items.length - 1];
  if (last?.tool) return DOING[viewTool(last.tool.name, last.tool.input).category];
  return "Thinking…";
}

export function ConversationPane({
  session,
  items,
  cards,
  jump,
  excerpt,
  onJumpHandled,
  onConnected,
  showExecution = true,
}: {
  session: Session;
  items: ConversationItem[];
  cards: PendingRequest[];
  jump?: { id: string } | null;
  excerpt?: { available: boolean; close: () => void };
  /** Only the live transcript needs a fresh signal. The footer keeps the actual session state. */
  onConnected?: (key: string) => void;
  showExecution?: boolean;
  onJumpHandled?: () => void;
}) {
  const [handled, setHandled] = useState<typeof jump>(null);
  const { mode, width } = useViewPrefs();
  const scroller = useRef<HTMLElement>(null);
  const firstCard = useRef<HTMLDivElement>(null);
  const saved = savedScroll.get(session.key);
  const stick = useRef(saved === undefined || saved === "bottom");
  const restored = useRef(saved === undefined || saved === "bottom");
  const [away, setAway] = useState(false);
  // What each measured turn changed; fetched again as the conversation grows.
  const [measured, setMeasured] = useState<TurnChanges[]>([]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: items isn't read here; a new row is the cue to fetch the changes again
  useEffect(() => {
    let gone = false;
    api
      .changes(session.key)
      .then((m) => !gone && setMeasured(m))
      .catch(() => {});
    return () => {
      gone = true;
    };
  }, [session.key, items]);
  /** How many rows there were when the reader left the bottom: more since means new activity. */
  const seenCount = useRef(items.length);
  const [cardBelow, setCardBelow] = useState(false);

  // Opened and closed rows and groups: the ids flipped from how they start.
  const [flipped, setFlipped] = useState<Set<string>>(() => new Set());
  const d: Disclosure = useMemo(
    () => ({
      jump: jump && jump !== handled ? jump.id : undefined,
      onJump: () => {
        setHandled(jump);
        onJumpHandled?.();
      },
      isOpen: (id, byDefault) => byDefault !== flipped.has(id),
      toggle: (id) =>
        setFlipped((s) => {
          const next = new Set(s);
          if (next.has(id)) next.delete(id);
          else next.add(id);
          return next;
        }),
    }),
    [flipped, jump, handled, onJumpHandled],
  );

  /** Where the reader is: near the bottom or not, and whether the first card is out of view below. */
  const measure = useCallback(() => {
    const el = scroller.current;
    if (!el) return;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM;
    stick.current = near;
    setAway(!near);
    if (near) seenCount.current = items.length;
    const card = firstCard.current;
    setCardBelow(!!card && card.offsetTop > el.scrollTop + el.clientHeight - 24);
    if (restored.current) savedScroll.set(session.key, near ? "bottom" : el.scrollTop);
  }, [session.key, items.length]);

  // New rows: follow them only while at the bottom; a refresh never pulls a reader who moved up.
  // A session left scrolled up opens where it was, once its rows are in.
  // biome-ignore lint/correctness/useExhaustiveDependencies: items and cards.length are cues to follow new rows and remeasure; saved is read once on purpose, so a later scroll save doesn't restore again
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    if (!restored.current && items.length) {
      el.scrollTop = typeof saved === "number" ? saved : el.scrollHeight;
      restored.current = true;
    } else if (stick.current) el.scrollTop = el.scrollHeight;
    measure();
  }, [items, cards.length, measure]);
  // The scroller's own size changes (a growing composer) keep the reader at the bottom if they were.
  useEffect(() => {
    const el = scroller.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      if (stick.current) el.scrollTop = el.scrollHeight;
      measure();
    });
    ro.observe(el);
    // So does a diagram, which is drawn a moment after the words around it.
    const off = onGrew(el, () => {
      if (stick.current) el.scrollTop = el.scrollHeight;
      measure();
    });
    return () => {
      ro.disconnect();
      off();
    };
  }, [measure]);

  const returnFromSource = () => {
    // The excerpt can be thousands of pixels away from the live tail. Follow the restored
    // messages on layout and move focus before the button disappears, even on a failed lookup.
    stick.current = restored.current = true;
    const el = scroller.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
      el.focus({ preventScroll: true });
    }
    excerpt?.close();
  };
  const jumpToLatest = () => {
    const el = scroller.current;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: reducedMotion() ? "auto" : "smooth" });
  };
  const jumpToCard = () => {
    firstCard.current?.scrollIntoView({ block: "start", behavior: reducedMotion() ? "auto" : "smooth" });
    firstCard.current?.querySelector<HTMLElement>("button:not([disabled]), input")?.focus({ preventScroll: true });
  };

  const live = showExecution && session.state === "running";
  const status = live
    ? doing(items)
    : session.state === "waiting"
      ? cards.some((r) => !r.delivery || r.delivery.retryable)
        ? "Waiting for your response…"
        : "Waiting…"
      : null;
  const empty = !items.length && !cards.length;

  return (
    <div className={`pane mode-${mode} width-${width}`}>
      {excerpt && (
        <Notice
          title={excerpt.available ? "Viewing the source event" : "The source event is unavailable."}
          actions={
            <Button variant="quiet" size="sm" onClick={returnFromSource}>
              Return to latest
            </Button>
          }
        />
      )}
      {session.replay && (
        <Notice tone="warning" title={session.replay === "incomplete" ? "Incomplete history" : "Restored history is unverified"}>
          Messages or actions may be missing. Check the outcome before repeating any work.
        </Notice>
      )}
      <div className="scroll-area">
        <section className="messages" aria-label="Conversation messages" tabIndex={-1} ref={scroller} onScroll={measure}>
          {empty ? (
            <p className="muted pad">
              {session.agent === "grok-build" ? "Messages appear here when Grok Build saves a readable transcript." : "No messages to show."}
            </p>
          ) : (
            <div className="transcript">
              <Transcript items={items} live={live} mode={mode} d={d} measured={measured} />
              {status && (
                <div className={`t-live ${session.state}`} role="status" aria-live="polite">
                  <span className="t-live-dot" aria-hidden="true" />
                  {status}
                </div>
              )}
              {cards.length > 0 && (
                <div className="t-cards" role="region" aria-label="Requests and answer delivery">
                  {cards.map((r, i) => (
                    <div key={r.id} ref={i === 0 ? firstCard : undefined}>
                      <RequestCard request={r} />
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </section>
        {/* Just above the composer; the waiting chip takes the place when both apply. */}
        {cardBelow ? (
          <button type="button" className="float-chip urgent" onClick={jumpToCard}>
            <span className="pulse" aria-hidden="true" /> Waiting for you
          </button>
        ) : (
          !excerpt &&
          away && (
            <button
              type="button"
              className={`float-chip ${items.length > seenCount.current ? "fresh" : ""}`}
              onClick={jumpToLatest}
              aria-label="Jump to latest"
            >
              {items.length > seenCount.current ? "↓ New activity" : "↓ Jump to latest"}
            </button>
          )
        )}
      </div>
      <div className="dock">
        <SessionFooter onConnected={onConnected} session={session} working={session.state === "running"} />
      </div>
    </div>
  );
}
