import { useContext, useRef, useState, type ReactNode } from "react";
import { messaging } from "./api.ts";
import type { Act } from "./MessagingPermissions.tsx";
import type { Data, Page } from "./MessagingSettings.tsx";
import { Jump, ProviderChoice, SettingsLinks } from "./SettingsLinks.tsx";
import { Group, NavRow, SettingRow, Switch } from "./settingsParts.tsx";
import { Actions, Button, Dialog, FieldMessage } from "./ui/index.ts";

export const num = (n: number) => n.toLocaleString(undefined, { maximumFractionDigits: 2 });
export const plural = (n: number, one: string, many = `${one}s`) => `${num(n)} ${n === 1 ? one : many}`;

export function AccessOverview({
  data,
  act,
  busy,
  open,
  status,
  loading = false,
}: {
  data: Data | null;
  act: Act;
  busy: boolean;
  open: (to: Page) => void;
  status: ReactNode;
  loading?: boolean;
}) {
  const { provider } = useContext(SettingsLinks);
  const p = data?.policy;
  return (
    <div className="management-grid access-overview">
      <div className="manage-stack">
        <Group id="access-general" title="General access">
          {status}
          {p && (
            <>
              <SettingRow id="ms-enabled" label="Agent messaging" help="Allow messages between sessions for all agents, subject to permissions and limits.">
                <Switch
                  checked={p.enabled}
                  state
                  labelledBy="ms-enabled"
                  describedBy="ms-enabled-help"
                  disabled={busy}
                  onChange={(on) => act("policy", { enabled: on }, on ? "Agent messaging is on." : "Agent messaging is off.")}
                />
              </SettingRow>
              <SettingRow
                id="ms-first-contact"
                label="Require first-contact approval"
                help="Ask before a new pair exchanges messages unless a project exception applies."
              >
                <Switch
                  checked={p.firstContactApproval}
                  state
                  labelledBy="ms-first-contact"
                  describedBy="ms-first-contact-help"
                  disabled={busy}
                  onChange={(on) =>
                    act("policy", { firstContactApproval: on }, on ? "First contact now needs your approval." : "First contact no longer needs approval.")
                  }
                />
              </SettingRow>
            </>
          )}
          <BrowserAccess />
        </Group>
        {data && (
          <Group id="ms-permissions" title="Projects & sessions">
            <NavRow
              id="ms-open-projects"
              label="Projects and directions"
              summary={
                data.registered.length
                  ? `${plural(data.registered.length, "project")} · ${plural(data.directions.length, "direction")}`
                  : "No projects registered"
              }
              onOpen={() => open("projects")}
            />
            <NavRow
              id="ms-open-contact"
              label="Project exceptions"
              summary={`${plural(data.selections.length, "project")} · ${data.policy.firstContactApproval ? "Allow first contact within selected projects" : "Inactive while first-contact approval is off"}`}
              onOpen={() => open("contact")}
            />
            <NavRow
              id="ms-open-pairs"
              label="Session pairs"
              summary={data.pairs.length ? `${num(data.pairs.length)} approved` : "None approved"}
              onOpen={() => open("pairs")}
            />
          </Group>
        )}
      </div>
      <div className="manage-stack" aria-busy={loading}>
        {data && (
          <Group id="ms-connection" title="Agent permissions">
            <NavRow
              id="ms-open-access"
              label="Agent access"
              summary={data.revocations.length ? `${num(data.revocations.length)} revoked` : "No sessions or agents revoked"}
              tone={data.revocations.length ? "warning" : undefined}
              onOpen={() => open("access")}
            />
            <NavRow id="ms-open-tools" label="Agent tools" summary="Which sessions have Agent Connector's tools loaded" onOpen={() => open("tools")} />
          </Group>
        )}
        {data && p && (
          <Group id="ms-limits" title="Limits & privacy">
            <NavRow
              id="ms-open-limits"
              label="Messaging limits"
              summary={`${plural(p.exchangeBudget, "message")} per exchange · ${num(p.sendsPerMinute)} per minute · approvals wait ${plural(p.heldExpiryMs / 60_000, "minute")} · up to ${plural(p.maxChars, "character")}`}
              onOpen={() => open("limits")}
            />
            <NavRow
              id="ms-open-data"
              label="Retention, purge and cleanup"
              summary={`Text kept ${plural(p.contentRetentionDays, "day")} · records ${plural(p.metadataRetentionDays, "day")}${
                data.pending > 0 ? ` · ${plural(data.pending, "cleanup")} pending` : ""
              }`}
              tone={data.pending > 0 ? "warning" : undefined}
              onOpen={() => open("data")}
            />
          </Group>
        )}
        <Group id="access-rules" title="Provider shortcuts">
          <SettingRow id="access-provider" label="Provider">
            <ProviderChoice />
          </SettingRow>
          <Jump to="agents" label="Approval routing and agent trust" agent={provider} />
          <Jump to="billing" mark="wallet" label="Spending limits and billing rules" />
          <Jump to="usage" mark="usage" label="Usage and charges" />
        </Group>
      </div>
    </div>
  );
}
// Browser sessions are independent of the messaging read. Keep this row available even if that read fails.
function BrowserAccess() {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const cancel = useRef<HTMLButtonElement>(null);
  const [notice, setNotice] = useState<{ tone: "info" | "danger"; text: string } | null>(null);
  const close = () => {
    if (!busy) setAsking(false);
  };
  async function signOut() {
    if (busy) return;
    setBusy(true);
    try {
      await messaging.post("sign-out-browsers", { confirmed: true });
      setNotice({ tone: "info", text: "Browsers signed out." });
    } catch (e) {
      setNotice({ tone: "danger", text: (e as Error).message });
    } finally {
      setBusy(false);
      setAsking(false);
    }
  }
  return (
    <>
      <SettingRow id="set-browsers" label="Browser access" help="End all paired browser sessions.">
        <Button
          onClick={() => {
            setNotice(null);
            setAsking(true);
          }}
          aria-haspopup="dialog"
        >
          Sign out browsers
        </Button>
      </SettingRow>
      {notice && <FieldMessage tone={notice.tone}>{notice.text}</FieldMessage>}
      <Dialog
        open={asking}
        title="Sign out every paired browser?"
        initialFocus={cancel}
        stepEscape
        onClose={close}
        footer={
          <Actions peers>
            <Button ref={cancel} disabled={busy} onClick={close}>
              Cancel
            </Button>
            <Button variant="danger" busy={busy} onClick={signOut}>
              Sign out
            </Button>
          </Actions>
        }
      >
        Each browser will need a fresh sign-in link from the desktop app. The desktop app, agents and approval hooks keep working.
      </Dialog>
    </>
  );
}
