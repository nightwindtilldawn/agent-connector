import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  AGENTS,
  api,
  formatTokens,
  subscribe,
  timeAgo,
  type ConversationItem,
  type Session,
  type Summary,
  type HookStatus,
  type PendingRequest,
  type QuotaReading,
} from "./api.ts";
import { LimitsPanel } from "./Limits.tsx";
import { RequestCard } from "./RequestCard.tsx";
import { SessionFooter } from "./ReplyBox.tsx";
import { Sidebar } from "./Sidebar.tsx";
import { TopBar } from "./TopBar.tsx";
import { SettingsDialog, useTheme } from "./Settings.tsx";

const STATE_LABEL: Record<Session["state"], string> = {
  running: "Running",
  waiting: "Waiting",
  idle: "Idle",
  closed: "",
};

function startOfToday() {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export function App() {
  const [sessions, setSessions] = useState<Session[]>([]);
  const [today, setToday] = useState<Summary | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [items, setItems] = useState<ConversationItem[]>([]);
  const [onlyOpen, setOnlyOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [requests, setRequests] = useState<PendingRequest[]>([]);
  const [hook, setHook] = useState<HookStatus | null>(null);
  const [quotas, setQuotas] = useState<QuotaReading[]>([]);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [theme, setTheme] = useTheme();
  const closeSettings = useCallback(() => setSettingsOpen(false), []);
  const [, tick] = useState(0);

  const refresh = useCallback(async () => {
    try {
      const [s, t, r, h, q] = await Promise.all([api.sessions(), api.summary(startOfToday()), api.requests(), api.hooks(), api.quotas().catch(() => [])]);
      setQuotas(q);
      setSessions(s);
      setToday(t);
      setRequests(r);
      setHook(h.claude);
      setError(null);
    } catch (e) {
      setError("Cannot reach the engine. Is it running?");
    }
  }, []);

  const loadConversation = useCallback(async (key: string | null) => {
    if (!key) return setItems([]);
    try {
      setItems(await api.conversation(key));
    } catch {
      setItems([]);
    }
  }, []);

  // Refresh when the engine says something changed, at most every 500 ms.
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  useEffect(() => {
    refresh();
    let timer: number | undefined;
    const unsubscribe = subscribe(() => {
      clearTimeout(timer);
      timer = window.setTimeout(() => {
        refresh();
        loadConversation(selectedRef.current);
      }, 500);
    });
    const clock = window.setInterval(() => tick((n) => n + 1), 30_000);
    return () => {
      unsubscribe();
      clearInterval(clock);
    };
  }, [refresh, loadConversation]);

  useEffect(() => {
    loadConversation(selected);
  }, [selected, loadConversation]);

  // The sidebar picks the first session on load (one not in a bar the user hid).
  const current = sessions.find((s) => s.key === selected) ?? null;
  const waiting = sessions.filter((s) => s.state === "waiting").length;
  const known = new Set(sessions.map((s) => s.key));
  // This session's cards, and any for a session not listed yet (just started).
  const cards = requests.filter((r) => {
    const key = `${r.agent}:${r.sessionId}`;
    return key === selected || !known.has(key);
  });
  const jumpToWaiting = () => {
    const r = requests[0];
    if (r) setSelected(`${r.agent}:${r.sessionId}`);
    else {
      const s = sessions.find((x) => x.state === "waiting");
      if (s) setSelected(s.key);
    }
  };
  useEffect(() => {
    document.title = requests.length ? `(${requests.length}) Agent Connector` : "Agent Connector";
  }, [requests.length]);

  return (
    <div className="app">
      <TopBar quotas={quotas} today={today} waiting={waiting} onJumpToWaiting={jumpToWaiting} hook={hook} onOpenSettings={() => setSettingsOpen(true)} />
      <SettingsDialog open={settingsOpen} onClose={closeSettings} theme={theme} setTheme={setTheme} hook={hook} setHook={setHook} />
      {error && <div className="error">{error}</div>}

      <Sidebar
        sessions={sessions}
        onlyOpen={onlyOpen}
        setOnlyOpen={setOnlyOpen}
        selected={selected}
        onSelect={setSelected}
      />

      <main className="conversation">
        {current ? <Conversation items={items} sessionKey={current.key} /> : <p className="muted pad">Pick a session.</p>}
        {cards.length > 0 && (
          <div className="cards">
            {cards.map((r) => (
              <RequestCard key={r.id} request={r} />
            ))}
          </div>
        )}
        {current && <SessionFooter key={current.key} session={current} />}
      </main>

      <aside className="details">
        <LimitsPanel quotas={quotas} onChange={setQuotas} />
        {current && <Details s={current} />}
      </aside>
    </div>
  );
}

function Conversation({ items, sessionKey }: { items: ConversationItem[]; sessionKey: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  // Follow new messages only while scrolled to the bottom; jump there on a new session.
  useEffect(() => {
    stick.current = true;
  }, [sessionKey]);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [items]);
  const onScroll = () => {
    const el = ref.current;
    if (el) stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  };
  if (!items.length) return <p className="muted pad">No messages to show.</p>;
  return (
    <div className="messages" ref={ref} onScroll={onScroll}>
      {items.map((m) =>
        m.tool ? (
          <details key={m.id} className="tool">
            <summary>
              <span className="tool-name">{m.tool.name}</span>
            </summary>
            <pre>{m.tool.input}</pre>
          </details>
        ) : m.role === "tool" ? (
          <details key={m.id} className="tool result">
            <summary>result</summary>
            <pre>{m.text}</pre>
          </details>
        ) : (
          <div key={m.id} className={`bubble ${m.role}`}>
            {m.text}
          </div>
        ),
      )}
    </div>
  );
}

function Details({ s }: { s: Session }) {
  const t = s.tokens;
  const rows: Array<[string, string]> = [
    ["Agent", AGENTS[s.agent]?.name ?? s.agent],
    ["Model", s.model ?? "Unknown"],
    ["State", s.state === "closed" ? "Closed" : STATE_LABEL[s.state]],
    ["Started", s.startedAt ? new Date(s.startedAt).toLocaleString() : ""],
    ["Last activity", timeAgo(s.updatedAt)],
    ["Client", s.client ?? ""],
    ["Folder", s.cwd ?? ""],
  ];
  const tokens: Array<[string, number]> = [
    ["Input", t.input],
    ["Output", t.output],
    ["  of which reasoning", t.reasoning],
    ["Cache read", t.cacheRead],
    ["Cache write", t.cacheWrite],
  ];
  return (
    <div className="pad">
      <h2 className="details-title">{s.title ?? "Untitled session"}</h2>
      <dl>
        {rows.map(([k, v]) => (
          <div key={k} className="kv">
            <dt>{k}</dt>
            <dd title={v}>{v}</dd>
          </div>
        ))}
      </dl>
      <h3 className="group">Tokens · {formatTokens(t.total)} in {t.calls} calls</h3>
      <dl>
        {tokens.map(([k, v]) => (
          <div key={k} className="kv">
            <dt>{k}</dt>
            <dd>{v.toLocaleString()}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
