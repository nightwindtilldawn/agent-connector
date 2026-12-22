// Settings → Messaging → Agent tools: what is known now about each open session's Agent Connector tools
// (src/messaging/readiness.ts). Read when the page opens and when asked; nothing here changes anything.
import { useCallback, useEffect, useRef, useState } from "react";
import type { ReadinessView } from "../../src/api-types.ts";
import { messaging } from "./api.ts";
import { readinessRows, readinessSummary, unattributedNote } from "./readiness-view.ts";
import { providerName } from "./settingsParts.tsx";
import { Badge, Button, Disclosure, EmptyState, Identity, Notice, SettingsGroup, StatusItem, StatusList } from "./ui/index.ts";

export function ReadinessPage() {
  const [view, setView] = useState<ReadinessView | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Reads are numbered: an older answer never replaces a newer one.
  const latest = useRef(0);
  const load = useCallback(async () => {
    const mine = ++latest.current;
    setBusy(true);
    try {
      const next = await messaging.get<ReadinessView>("readiness");
      if (mine !== latest.current) return;
      setView(next);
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
      {view && view.unread.length > 0 && (
        <Notice tone="warning" live={false}>
          {view.unread.map(providerName).join(", ")}: the session list couldn't be read now, so its sessions aren't shown.
        </Notice>
      )}
      <SettingsGroup
        id="ms-tools"
        title="Agent Connector tools"
        help="What each open session's client reported when it started, without asking the agent. This shows what is known; it gives no access and takes none away."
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
              const summary = readinessSummary(s.tools);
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
