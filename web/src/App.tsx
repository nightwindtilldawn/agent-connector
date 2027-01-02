import { contacts, contactSignals, claimAnnouncement } from "./heldContacts.ts";
import { Activity, useRef, useCallback, useEffect, useState } from "react";
import {
  AGENTS,
  sessionTokenSummary,
  api,
  subscribe,
  timeAgo,
  type ConversationItem,
  type Session,
  type Summary,
  type Hooks,
  type PendingRequest,
  type HeldMessage,
} from "./api.ts";
import { observeReplyHolds } from "./ReplyBox.tsx";
import { LimitsPanel, usePlanLimits } from "./Limits.tsx";
import { RunInspector } from "./RunPlan.tsx";
import type { PlanView } from "../../src/run-plan.ts";
import { ConversationPane } from "./ConversationPane.tsx";
import { RequestCard } from "./RequestCard.tsx";
import { HeldMessageCard } from "./HeldMessageCard.tsx";
import { watchQuery } from "./watchQuery.ts";
import { watchDashboard } from "./dashboard.ts";
import { pageTitle, waitingRows } from "./waiting.ts";
import { Sidebar, useSidebarPreferences, WIDTH } from "./Sidebar.tsx";
import { Button, CopyField, Dialog, Disclosure, Notice } from "./ui/index.ts";
import { paneLayout, RightPanelDivider } from "./ResizeHandle.tsx";
import { TopBar } from "./TopBar.tsx";
import { SettingsDialog, useTheme, type SettingsSection } from "./Settings.tsx";
import { UpdateNotice } from "./UpdateNotice.tsx";
import { PausedNotice } from "./PausedNotice.tsx";
import { clearFinished, useFinished } from "./finished.ts";
import { MessagesPage } from "./Messages.tsx";
import { ClaudePage } from "./ClaudeSession.tsx";
import { StatsPage } from "./Stats.tsx";
import { viewAt, sessionUrl, boardRedirect } from "./workspace.ts";

import { Workbench } from "./Workbench.tsx";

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

function linkedKey() {
  return new URL(window.location.href).searchParams.get("session") || null;
}

/** The view the address names. Team is its own destination, beside the ones the workbench's own addresses name. */
function linkedView() {
  const url = new URL(window.location.href);
  if (url.searchParams.get("view") === "claude-agent" && !url.searchParams.get("session")) return "claude-agent";
  return url.searchParams.get("view") === "team" && !url.searchParams.get("session") ? "team" : viewAt(url);
}

export function App() {
  const arrangement = useSidebarPreferences();
  const [sessions, setSessions] = useState<Session[]>([]);
  const [today, setToday] = useState<Summary | null>(null);
  const [selected, setSelected] = useState(linkedKey);
  const [view, setView] = useState(linkedView);
  const [drawer, setDrawer] = useState<"sessions" | "details" | null>(null);
  const [viewport, setViewport] = useState(() => document.documentElement.clientWidth);
  const { collapsed, width } = arrangement.prefs;
  const layoutAt = useCallback((size: number) => paneLayout(size, collapsed ? WIDTH.rail : width, collapsed ? WIDTH.rail : WIDTH.min), [collapsed, width]);
  const layout = layoutAt(viewport);
  const showDetails = view !== "messages" && view !== "usage" && layout.detailsDrawer;
  const sideButton = useRef<HTMLButtonElement>(null);
  const detailsButton = useRef<HTMLButtonElement>(null);
  const closeDrawer = () => {
    setDrawer(null);
    const opener = drawer === "sessions" ? sideButton : detailsButton;
    requestAnimationFrame(() => {
      if (document.activeElement === document.body) opener.current?.focus();
    });
  };
  useEffect(() => {
    const resize = () => {
      const size = document.documentElement.clientWidth;
      const next = layoutAt(size);
      // When a focused pane can no longer dock, keep it open through the transition.
      const active = document.activeElement;
      if (next.sideDrawer && active?.closest(".sidebar")) setDrawer("sessions");
      else if (next.detailsDrawer && active?.closest(".details:not(.msg-inspector)")) setDrawer("details");
      setViewport(size);
    };
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, [layoutAt]);
  useEffect(() => {
    if ((drawer === "sessions" && !layout.sideDrawer) || (drawer === "details" && !showDetails)) setDrawer(null);
  }, [drawer, layout.sideDrawer, showDetails]);
  const select = useCallback((key: string | null, replace = false, workspace = false) => {
    const url = sessionUrl(window.location.href, key, workspace);
    if (url.href !== window.location.href) {
      if (replace) window.history.replaceState(window.history.state, "", url);
      else window.history.pushState(null, "", url);
    }
    setDrawer(null);
    setView(workspace ? "workspace" : null);
    setSelected(key);
  }, []);
  // The sidebar's own pick when the page opens (`replace`) doesn't take over an open Statistics page; a click does.
  const selectFromSidebar = useCallback(
    (key: string | null, replace = false) => {
      if (replace && linkedView()) return;
      select(key, replace);
    },
    [select],
  );
  const openView = useCallback((next: "workspace" | "messages" | "stats" | "team" | "usage" | "claude-agent") => {
    if (linkedView() === next && !linkedKey()) return;
    const url = new URL(window.location.href);
    url.searchParams.delete("session");
    url.searchParams.set("view", next);
    window.history.pushState(next === "usage" ? { usageBack: true, fromStats: linkedView() === "stats" } : null, "", url);
    setSelected(null);
    setDrawer(null);
    setView(next);
  }, []);
  useEffect(() => {
    // Replace the retired entry in place so Back and Forward never stop on a redirect.
    const redirect = () => {
      const url = boardRedirect(window.location.href);
      if (url) window.history.replaceState(window.history.state, "", url);
    };
    redirect();
    const onPop = () => {
      redirect();
      setSelected(linkedKey());
      setDrawer(null);
      setView(linkedView());
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);
  // A finished turn is seen once its conversation is open here with the window in front (finished.ts).
  const finishedAt = useFinished();
  const unseen = !!selected && selected in finishedAt;
  useEffect(() => {
    if (!unseen || !selected) return;
    const look = () => {
      if (document.visibilityState === "visible" && document.hasFocus()) clearFinished([selected]);
    };
    look();
    window.addEventListener("focus", look);
    document.addEventListener("visibilitychange", look);
    return () => {
      window.removeEventListener("focus", look);
      document.removeEventListener("visibilitychange", look);
    };
  }, [selected, unseen]);
  /** The loaded conversation, with the session it belongs to (never shown for another). */
  const [conv, setConv] = useState<{ key: string | null; items: ConversationItem[]; supported: boolean } & PlanView>({
    key: null,
    items: [],
    plan: null,
    previous: null,
    run: null,
    supported: false,
  });
  const [sourceJump, setSourceJump] = useState<{ key: string; run: string; id: string } | null>(null);
  const [sourceView, setSourceView] = useState<{ request: NonNullable<typeof sourceJump>; items: ConversationItem[] | null } | null>(null);
  const [planError, setPlanError] = useState<string | null>(null);
  const [inspectorTab, setInspectorTab] = useState<"Plan" | "Details">("Plan");
  const [onlyOpen, setOnlyOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [requests, setRequests] = useState<PendingRequest[]>([]);
  const [held, setHeld] = useState<HeldMessage[]>([]);
  const [signals] = useState(contactSignals);
  const currentContacts = useRef(new Set<string>());
  const [announcement, setAnnouncement] = useState("");
  const grouped = contacts(held);
  // Show the pair and message outcomes together after the hold leaves the list.
  const [refused, setRefused] = useState<Array<{ message: HeldMessage; reason: string }>>([]);
  const shownRefused = refused.filter((r) => !held.some((m) => m.id === r.message.id));
  const rememberRefusal = (message: HeldMessage, reason: string) =>
    setRefused((r) => [...r.filter((x) => x.message.id !== message.id), { message: { ...message, text: null }, reason }]);
  const dismissRefusal = (id: string) => setRefused((all) => all.filter((x) => x.message.id !== id));
  const [hooks, setHooks] = useState<Hooks | null>(null);
  const [usageSection, setUsageSection] = useState<SettingsSection>("usage");
  const [settingsProvider, scopeSettings] = useState<string>();
  const [settingsOverDraft, setSettingsOverDraft] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  // The category Settings opens on: the last one used, or Agents from an integration warning.
  const [settingsSection, setSettingsSection] = useState<SettingsSection>("general");
  const openSettings = useCallback(
    (section?: SettingsSection, suspended = false, provider?: string) => {
      if (settingsOpen) return;
      if (section) setSettingsSection(section);
      scopeSettings(provider ?? (section === "capabilities" ? "all" : undefined));
      setSettingsOverDraft(suspended);
      setSettingsOpen(true);
    },
    [settingsOpen],
  );
  const [theme, setTheme] = useTheme();
  const closeSettings = useCallback(() => setSettingsOpen(false), []);
  const [, tick] = useState(0);

  const [changes] = useState(() => new EventTarget());
  const [heldUnread, setHeldUnread] = useState(false);
  useEffect(
    () =>
      watchDashboard(changes, signals, startOfToday, {
        sessions(s) {
          observeReplyHolds(s);
          setSessions(s);
        },
        requests: setRequests,
        today: setToday,
        hooks: setHooks,
        held(m, arrivals) {
          setHeld(m);
          currentContacts.current = new Set(contacts(m).keys());
          for (const id of arrivals)
            if (currentContacts.current.has(id))
              void claimAnnouncement(id).then((won) => {
                if (won && currentContacts.current.has(id)) setAnnouncement("A pair needs your approval. Message " + id + ".");
              });
        },
        heldRead: (read) => setHeldUnread(!read),
        reached: (reached) => setError(reached ? null : "Cannot reach the engine. Is it running?"),
      }),
    [changes, signals],
  );

  const limits = usePlanLimits(changes, sessions);

  // Refresh when the engine says something changed, at most every 500 ms.
  useEffect(() => {
    let timer: number | undefined;
    const unsubscribe = subscribe(
      () => {
        if (timer !== undefined) return;
        timer = window.setTimeout(() => {
          timer = undefined;
          changes.dispatchEvent(new Event("change"));
        }, 500);
      },
      signals.receive,
      undefined,
      () => changes.dispatchEvent(new Event("memory")),
    );
    const clock = window.setInterval(() => tick((n) => n + 1), 30_000);
    return () => {
      unsubscribe();
      clearTimeout(timer);
      clearInterval(clock);
    };
  }, [changes, signals]);

  const listed = sessions.find((s) => s.key === selected);
  const lookupKey = listed ? null : selected;
  const [lookup, setLookup] = useState<{ key: string; session: Session | null; error?: string } | null>(null);
  useEffect(() => {
    if (!lookupKey) return;
    return watchQuery(
      changes,
      (signal) => api.session(lookupKey, signal),
      (session) => setLookup({ key: lookupKey, session }),
      () => setLookup({ key: lookupKey, session: null, error: "Could not load this conversation." }),
    );
  }, [lookupKey, changes]);

  const linked = lookup?.key === selected ? lookup : null;
  const current = listed ?? linked?.session;
  const currentKey = current?.key;
  // The plan on show: the latest run's, or an earlier run's when the latest reported none.
  const shownPlan = conv.plan ?? conv.previous;
  const jump = sourceJump && sourceJump.key === currentKey && sourceJump.run === shownPlan?.id ? sourceJump : null;
  useEffect(() => {
    if (!currentKey) return;
    return watchQuery(
      changes,
      (signal) => api.conversation(currentKey, signal),
      (view) => {
        setConv({ key: currentKey, ...view });
        setPlanError(null);
      },
      () => setPlanError(currentKey),
    );
  }, [currentKey, changes]);
  const clearJump = useCallback(() => setSourceJump(null), []);
  useEffect(() => {
    if (currentKey !== sourceJump?.key && sourceJump) clearJump();
  }, [currentKey, sourceJump, clearJump]);
  const inTranscript = jump && conv.items.some((item) => item.id === jump.id);
  useEffect(() => {
    if (!jump || inTranscript) return;
    const controller = new AbortController();
    api
      .conversation(jump.key, controller.signal, jump.id)
      .then(({ items }) => {
        if (!controller.signal.aborted) setSourceView({ request: jump, items: items.some((item) => item.id === jump.id) ? items : null });
      })
      .catch(() => {
        if (!controller.signal.aborted) setSourceView({ request: jump, items: null });
      });
    return () => controller.abort();
  }, [jump, inTranscript]);
  const excerpt = jump && sourceView?.request === jump && !inTranscript ? sourceView : null;

  const cards = requests.filter((r) => `${r.agent}:${r.sessionId}` === selected);
  // One list of what's waiting: the tab title and the top bar's "N waiting" list both read it (waitingRows is waitingList, titled).
  const waitingNow = waitingRows(sessions, requests);
  const title = pageTitle(waitingNow);
  useEffect(() => {
    document.title = title;
  }, [title]);

  // Keep the Statistics filters while exploring Usage. React suspends its reads
  // and focus observers for the entire detour.
  const visitingUsage = view === "usage";
  // A native Back can change the URL while a report's editor has a draft.
  // Keep that editor mounted until its ordinary leave guard releases it.
  // Forward into Usage likewise cannot replace an open local Settings editor.
  const report = !settingsOpen && (visitingUsage || usageSection !== "usage");
  const modalOpen = settingsOpen || report;
  const keepStats = visitingUsage && window.history.state?.fromStats === true;
  const inWorkspace = view === "home" || view === "workspace" || view === "team" || view === "claude-agent";
  const land = useCallback(
    (empty: boolean) => {
      const url = new URL(window.location.href);
      if (viewAt(url) !== "home") return;
      if (viewAt(url, empty) === null) select(null, true);
      else setView("workspace");
    },
    [select],
  );
  const inbox = (
    <>
      {" "}
      {heldUnread && (
        <div className="pad">
          <Notice tone="warning" title="Messages that wait for you couldn't be read">
            One may need your approval that isn't shown. They are read again by themselves.
          </Notice>
        </div>
      )}
      {held.length + shownRefused.length > 0 && (
        <div className="pad held-messages">
          {Array.from(grouped, ([id, messages]) => (
            <details key={id} className="card">
              <summary style={{ cursor: "pointer" }}>
                {"agent" in messages[0].from && (
                  <>
                    {messages[0].from.agentName} · {messages[0].from.sessionId.slice(0, 8)} ↔ {messages[0].to.agentName} ·{" "}
                    {messages[0].to.sessionId.slice(0, 8)} ·{" "}
                  </>
                )}
                {messages[0].pairApproved ? "Pair approved · Send or decline" : "This pair needs your approval"} · {messages.length}{" "}
                {messages.length === 1 ? "message" : "messages"}
              </summary>
              {messages.map((m) => (
                <HeldMessageCard key={m.id} message={m} onRefused={(reason) => rememberRefusal(m, reason)} />
              ))}
            </details>
          ))}
          {shownRefused.map((r) => (
            <HeldMessageCard key={r.message.id} message={r.message} refused={r.reason} onDismiss={() => dismissRefusal(r.message.id)} />
          ))}
        </div>
      )}
    </>
  );
  const conversation = (showExecution = true) =>
    current ? (
      <ConversationPane
        showExecution={showExecution}
        key={current.key}
        session={current}
        items={excerpt?.items ?? (conv.key === current.key ? conv.items : [])}
        cards={cards}
        jump={jump}
        excerpt={excerpt ? { available: !!excerpt.items, close: clearJump } : undefined}
        onJumpHandled={excerpt ? undefined : clearJump}
      />
    ) : selected ? (
      <div className="pad">
        <p className="muted" role="status">
          {linked?.error ?? (cards.length ? "Waiting for session details…" : linked ? "This conversation is not available." : "Loading conversation…")}
        </p>
        {cards.map((card) => (
          <RequestCard key={card.id} request={card} />
        ))}
      </div>
    ) : (
      <p className="muted pad">Pick a session.</p>
    );
  const inspector = (assignment?: React.ReactNode, onSource?: () => void) =>
    current ? (
      <RunInspector
        key={current.key}
        tab={inspectorTab}
        setTab={setInspectorTab}
        supported={conv.supported}
        view={conv.key === current.key ? conv : null}
        loading={conv.key !== current.key}
        failed={planError === current.key}
        onSource={(id) => {
          onSource?.();
          if (shownPlan) setSourceJump({ key: current.key, run: shownPlan.id, id });
        }}
      >
        {!inWorkspace && <LimitsPanel {...limits} />}
        <Details s={current} inspector={inWorkspace} />
        {assignment}
        {inWorkspace && <LimitsPanel {...limits} inspector />}
      </RunInspector>
    ) : null;
  const detailsTitle = current && view !== "stats" ? "Plan and details" : "Plan limits";
  const openSession = (key: string) => select(key, false, inWorkspace);
  return (
    <div className={inWorkspace || view === "usage" ? "app workspace-open" : "app"} data-compact-details={(!inWorkspace && showDetails) || undefined}>
      <TopBar
        quotas={limits.rings}
        onOpenUsage={(source) => openSettings("usage", false, source)}
        today={today}
        waiting={waitingNow}
        onOpenWaiting={openSession}
        onOpenWorkspace={() => openView("workspace")}
        workspaceOpen={inWorkspace && view !== "team"}
        // Team is a destination from the first launch, whatever any project's setting: with Team off it opens the
        // project's setup, which changes nothing by being opened. This page reads nothing for it.
        onOpenTeam={() => openView("team")}
        teamOpen={view === "team"}
        hooks={hooks}
        onOpenSettings={openSettings}
        onOpenStats={() => openView("stats")}
        statsOpen={view === "stats"}
        onOpenMessages={() => openView("messages")}
        messagesOpen={view === "messages"}
      />
      <span role="status" className="sr-only">
        {announcement}
      </span>
      <SettingsDialog
        limits={limits}
        key={report ? "report" : "settings"}
        usageEntry={report}
        historyExit={report && !visitingUsage}
        suspended={!report && settingsOverDraft}
        initialProvider={report ? "all" : settingsProvider}
        onClaude={() => {
          setUsageSection("usage");
          closeSettings();
          openView("claude-agent");
        }}
        onOpenSession={(key) => {
          setUsageSection("usage");
          closeSettings();
          openSession(key);
        }}
        open={modalOpen}
        onClose={
          report
            ? () => {
                setUsageSection("usage");
                if (linkedView() !== "usage") return;
                if (window.history.state?.usageBack) window.history.back();
                else openView("workspace");
              }
            : closeSettings
        }
        section={report ? usageSection : settingsSection}
        onSection={report ? setUsageSection : setSettingsSection}
        theme={theme}
        setTheme={setTheme}
        hooks={hooks}
        setHooks={setHooks}
        changes={changes}
      />
      <PausedNotice changes={changes}>{error && <div className="error">{error}</div>}</PausedNotice>
      <UpdateNotice />

      {view === "claude-agent" ? (
        <ClaudePage back={() => openView("workspace")} settingsOpen={modalOpen} />
      ) : inWorkspace ? (
        <Workbench
          onLanding={view === "home" ? land : undefined}
          changes={changes}
          input={!listed && current ? [...sessions, current] : sessions}
          requests={requests}
          aliases={arrangement.prefs.sessions}
          setArchived={(key, hidden) => arrangement.setSession(key, { hidden })}
          nameStartedSession={(key, name) => arrangement.setSession(key, { name })}
          session={selected ?? undefined}
          openSession={(key) => {
            setInspectorTab("Plan");
            select(key ?? null, false, true);
          }}
          conversation={conversation}
          inspector={inspector}
          inbox={inbox}
          onSessions={() => select(currentKey ?? sessions[0]?.key ?? null)}
          settingsOpen={modalOpen}
          onSettings={openSettings}
          disconnected={!!error}
          team={view === "team"}
          onTeam={() => openView("team")}
          onWorkspace={() => openView("workspace")}
        />
      ) : visitingUsage && !keepStats ? null : (
        <Activity mode={report || visitingUsage ? "hidden" : "visible"}>
          {(layout.sideDrawer || showDetails) && (
            <div className="pane-tools">
              {layout.sideDrawer && (
                <Button size="sm" variant="quiet" ref={sideButton} aria-haspopup="dialog" onClick={() => setDrawer("sessions")}>
                  Sessions
                </Button>
              )}
              {showDetails && (
                <Button size="sm" variant="quiet" ref={detailsButton} aria-haspopup="dialog" onClick={() => setDrawer("details")}>
                  {detailsTitle}
                </Button>
              )}
            </div>
          )}
          <Dialog
            open
            title="Sessions"
            className="pane-drawer"
            side="left"
            docked={!layout.sideDrawer}
            suspended={modalOpen || drawer !== "sessions"}
            returnFocus={sideButton}
            onClose={closeDrawer}
          >
            <Sidebar
              drawer={layout.sideDrawer}
              maxWidth={layout.maxSidebar}
              arrangement={arrangement}
              sessions={!listed && current ? [...sessions, current] : sessions}
              onlyOpen={onlyOpen}
              setOnlyOpen={setOnlyOpen}
              selected={selected}
              onSelect={selectFromSidebar}
            />
          </Dialog>

          {view === "messages" ? (
            <MessagesPage
              divider={<RightPanelDivider available={layout.available} defaultWidth={420} />}
              onOpenSession={select}
              changes={changes}
              sessions={sessions}
              aliases={arrangement.prefs.sessions}
              onRefused={rememberRefusal}
              refusedNotices={shownRefused.map((r) => (
                <div key={r.message.id} className="msg-feedback" role="status">
                  {r.reason}{" "}
                  <button type="button" className="msg-link" onClick={() => dismissRefusal(r.message.id)}>
                    Dismiss
                  </button>
                </div>
              ))}
              planLimits={<LimitsPanel inspector {...limits} />}
            />
          ) : (
            <>
              {!showDetails && <RightPanelDivider available={layout.available} />}
              <main className="conversation">
                {inbox}
                {view === "stats" || keepStats ? (
                  <StatsPage onUsage={() => openView("usage")} changes={changes} onOpen={(key) => select(key)} />
                ) : (
                  conversation()
                )}
              </main>

              <Dialog
                open
                title={detailsTitle}
                className="pane-drawer"
                side
                docked={!showDetails}
                suspended={modalOpen || drawer !== "details"}
                returnFocus={detailsButton}
                onClose={closeDrawer}
              >
                {current && view !== "stats" ? (
                  inspector(undefined, showDetails ? closeDrawer : undefined)
                ) : (
                  <aside className="details">
                    <LimitsPanel {...limits} />
                  </aside>
                )}
              </Dialog>
            </>
          )}
        </Activity>
      )}
    </div>
  );
}

function Details({ s, inspector }: { s: Session; inspector: boolean }) {
  const t = s.tokens;
  const rows: Array<[string, string]> = [
    ["Agent", AGENTS[s.agent]?.name ?? s.agent],
    ["Model", s.model ?? "Unknown"],
    ["State", s.state === "closed" ? "Closed" : STATE_LABEL[s.state]],
    ["Started", s.startedAt ? new Date(s.startedAt).toLocaleString() : ""],
    ["Last activity", timeAgo(s.updatedAt)],
    ["Client", s.client ?? ""],
  ];
  if (!inspector) rows.push(["Folder", s.cwd ?? ""]);
  const tokens: Array<[string, number]> = [
    ["Input", t.input],
    ["Output", t.output],
    ["  of which reasoning", t.reasoning],
    ["Cache read", t.cacheRead],
    ["Cache write", t.cacheWrite],
  ];
  const breakdown = (
    <dl>
      {tokens.map(([k, v]) => (
        <div key={k} className="kv">
          <dt>{k}</dt>
          <dd>{v.toLocaleString()}</dd>
        </div>
      ))}
    </dl>
  );
  const usage = sessionTokenSummary(s);
  return (
    <div className={inspector ? "ui-inspector session-info" : "pad"}>
      <h2 className="details-title">{s.title ?? "Untitled session"}</h2>
      <dl>
        {rows
          .filter(([, v]) => !inspector || v)
          .map(([k, v]) => (
            <div key={k} className="kv">
              <dt>{k}</dt>
              <dd title={v}>{v}</dd>
            </div>
          ))}
      </dl>
      {inspector &&
        (s.cwd ? (
          <Disclosure summary="Working directory" chevron="end">
            <CopyField label="Full path" value={s.cwd} />
          </Disclosure>
        ) : (
          <small>Directory unavailable</small>
        ))}
      {!usage ? (
        <p>Token usage unavailable</p>
      ) : inspector ? (
        <Disclosure summary={usage} chevron="end">
          {breakdown}
        </Disclosure>
      ) : (
        <>
          <h3 className="group">{usage}</h3>
          {breakdown}
        </>
      )}
    </div>
  );
}
