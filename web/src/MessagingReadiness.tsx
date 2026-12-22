// Settings → Messaging → Agent tools: what is known now about each open session's Agent Connector tools
// (src/messaging/readiness.ts). Read when the page opens and when asked; nothing here changes anything.
import { useCallback, useEffect, useRef, useState } from "react";
import type { ReadinessView } from "../../src/api-types.ts";
import { messaging } from "./api.ts";
import { readinessRows, readingStale, recordedRow, shownSummary, unattributedNote } from "./readiness-view.ts";
import { providerName } from "./settingsParts.tsx";
import { Badge, Button, Disclosure, EmptyState, Identity, Notice, SettingsGroup, StatusItem, StatusList } from "./ui/index.ts";

const clock = (at: number | null) => (at === null ? "" : new Date(at).toLocaleTimeString());

export function ReadinessPage() {
  const [view, setView] = useState<ReadinessView | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // When this page took the reading it shows, by this window's clock, and whether that is now too long ago.
  const [readAt, setReadAt] = useState<number | null>(null);
  const [stale, setStale] = useState(false);
  // Reads are numbered: an older answer never replaces a newer one.
  const latest = useRef(0);
  const load = useCallback(async () => {
    const mine = ++latest.current;
    setBusy(true);
    try {
      const next = await messaging.get<ReadinessView>("readiness");
      if (mine !== latest.current) return;
      setView(next);
      setReadAt(Date.now());
      setStale(false);
      setFailed(null);
    } catch (e) {
      if (mine === latest.current) setFailed((e as Error).message);
    } finally {
      if (mine === latest.current) setBusy(false);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);
  // A reading left on screen goes out of date: say so once the engine itself would no longer count its reports.
  useEffect(() => {
    if (!view || readAt === null) return;
    const left = readAt + view.ttlMs - Date.now();
    if (readingStale(readAt, Date.now(), view.ttlMs)) {
      setStale(true);
      return;
    }
    const timer = window.setTimeout(() => setStale(true), left);
    return () => clearTimeout(timer);
  }, [view, readAt]);

  const refresh = (
    <Button size="sm" busy={busy} onClick={() => void load()}>
      Refresh tool status
    </Button>
  );
  const shared = view?.relays.filter((r) => r.unattributed > 0) ?? [];
  return (
    <div className="ms-page">
      {failed && (
        <Notice tone="danger" title="Tool status not updated">
          {failed}
        </Notice>
      )}
      {view && stale && (
        <Notice tone="info" title="This reading is out of date">
          It was taken at {clock(readAt)} and no longer shows the current state. Refresh tool status to read it again.
        </Notice>
      )}
      {view && view.unread.length > 0 && (
        <Notice tone="warning" live={false}>
          {view.unread.map(providerName).join(", ")}: the session list couldn't be read now, so its sessions aren't shown.
        </Notice>
      )}
      <SettingsGroup
        id="ms-tools"
        title="Agent Connector tools"
        help={
          <>
            What each open session's client reported when it started, without asking the agent. This shows what is known; it gives no access and takes none
            away.{readAt !== null && ` As read at ${clock(readAt)}.`}
          </>
        }
        actions={refresh}
      >
        {!view && !failed && (
          <p role="status" className="ui-footnote">
            Reading tool status…
          </p>
        )}
        {view && view.sessions.length === 0 && <EmptyState>No open sessions.</EmptyState>}
        {view && view.sessions.length > 0 && (
          <ul className="ms-list">
            {view.sessions.map((s) => {
              const summary = shownSummary(s.tools, stale);
              return (
                <li key={s.id} className="ms-item ms-item-block">
                  <div className="ms-item-row">
                    <span className="ms-item-main">
                      <Identity agent={s.agent} title={s.title || "Untitled session"} meta={s.agentName} />
                    </span>
                    <Badge tone={summary.tone} icon={summary.tone !== "neutral"}>
                      {summary.label}
                    </Badge>
                  </div>
                  <Disclosure className="ms-tech" summary="Details">
                    <StatusList>
                      {readinessRows(s.tools, view.at).map((row) => (
                        <StatusItem key={row.id} tone={row.tone} label={row.label} value={row.value} note={row.note} />
                      ))}
                    </StatusList>
                  </Disclosure>
                </li>
              );
            })}
          </ul>
        )}
      </SettingsGroup>
      {view && view.recorded.length > 0 && (
        <SettingsGroup
          id="ms-tools-recorded"
          title="Recent startups by agent"
          help="The furthest point any client of each agent reached lately, kept in the Capability Registry. It describes the agent on this computer, not any one session, and gives no access."
        >
          <StatusList>
            {view.recorded.map((r) => {
              const row = recordedRow(r.startup, view.at);
              return <StatusItem key={r.agent} tone={stale ? "neutral" : row.tone} label={r.agentName} value={row.value} note={row.note} />;
            })}
          </StatusList>
        </SettingsGroup>
      )}
      {shared.length > 0 && (
        <SettingsGroup
          id="ms-tools-shared"
          title="Shared connections"
          help="Some agents use one connection for several sessions. Each of those sessions shows as connected once it uses a tool."
        >
          <StatusList>
            {shared.map((r) => (
              <StatusItem key={r.agent} tone="neutral" label={r.agentName} value={unattributedNote(r.unattributed)} />
            ))}
          </StatusList>
        </SettingsGroup>
      )}
    </div>
  );
}
