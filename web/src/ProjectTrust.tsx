import { useState } from "react";
import type { MemoryRule, SessionMemoryView } from "../../src/api-types.ts";
import type { api } from "./api.ts";
import { AgentLogo } from "./AgentLogo.tsx";
import { Confirm, providerName } from "./settingsParts.tsx";
import { Actions, Button, Checkbox, DisclosureRow, FieldMessage, RadioChoices, Select, TextField } from "./ui/index.ts";

const MODES = [
  { value: "manual", label: "Manual" },
  { value: "project", label: "Project Trusted" },
] as const;

type Controls = {
  view: SessionMemoryView;
  editable: boolean;
  busy: boolean;
  change: (action: Parameters<typeof api.sessionMemory>[1]) => Promise<void>;
};

export function permissions({ read, contribute }: { read: boolean; contribute: boolean }) {
  return read ? (contribute ? "Read and contribute" : "Read only") : contribute ? "Contribute only" : "No access";
}

function matches(a: MemoryRule, b: { agent: string; profile: string }) {
  return a.agent === b.agent && a.profile === b.profile;
}

function PolicyEditor({ view: { trust, providers }, busy, change, cancel }: Controls & { cancel: () => void }) {
  const [mode, setMode] = useState(trust.mode);
  const [rules, setRules] = useState<MemoryRule[]>(() =>
    providers.map(({ agent, profile }) => trust.rules.find((rule) => matches(rule, { agent, profile })) ?? { agent, profile, read: false, contribute: false }),
  );
  const [confirmed, setConfirmed] = useState(false);
  const selected = mode === "project" ? rules.filter((rule) => rule.read || rule.contribute) : [];
  const dirty =
    !trust.configured ||
    mode !== trust.mode ||
    selected.length !== trust.rules.length ||
    selected.some((rule) => !trust.rules.some((old) => matches(old, rule) && old.read === rule.read && old.contribute === rule.contribute));
  const granting = selected.length > 0;
  function toggle(agent: string, permission: "read" | "contribute") {
    setConfirmed(false);
    setRules((list) => list.map((r) => (r.agent === agent ? { ...r, [permission]: !r[permission] } : r)));
  }
  return (
    <fieldset className="ui-fieldset memory-policy" disabled={busy}>
      <legend className="ui-visually-hidden">Authorization mode</legend>
      <div className="ui-row">
        <div className="ui-row-text">
          <span className="ui-row-label">Access</span>
          <span className="ui-row-help">
            {mode === "project"
              ? "Eligible sessions get access on their next Memory call, and keep it through reconnects and restarts."
              : "You approve each session with a code. A replacement connection needs a new approval."}
          </span>
        </div>
        <div className="ui-row-control memory-mode">
          <RadioChoices
            peers
            label="Access"
            options={MODES}
            value={mode}
            onChoose={(choice) => {
              setConfirmed(false);
              setMode(choice);
            }}
          />
        </div>
      </div>
      {mode === "project" && (
        <>
          {!providers.length && <p className="ui-empty">No integrations currently qualify for automatic access.</p>}
          {providers.map(({ agent, name, recipient }, i) => (
            <div className="ui-row memory-provider" key={agent}>
              <AgentLogo agent={agent} size={21} />
              <div className="ui-row-text">
                <span className="ui-row-label">{name}</span>
                <span className="ui-row-help">{recipient}</span>
              </div>
              <div className="ui-row-control memory-options">
                {(["read", "contribute"] as const).map((permission) => {
                  const label = permission === "read" ? "Read" : "Contribute";
                  return (
                    <Checkbox
                      key={permission}
                      aria-label={name + " " + label}
                      checked={rules[i][permission]}
                      onChange={() => toggle(agent, permission)}
                      label={label}
                    />
                  );
                })}
              </div>
            </div>
          ))}
        </>
      )}
      <div className="ui-row ui-row--stack">
        {mode === "project" && (
          <span className="ui-row-help">
            Readers see shared excerpts and unverified findings. Contributions become visible to current and future project readers.
          </span>
        )}
        {mode === "project" && (
          <FieldMessage tone="warning">
            Connector can’t verify who receives shared records. Forwarding or misrouting can expose them or misattribute findings. Keep private material out.
          </FieldMessage>
        )}
        {mode === "project" &&
          (granting ? (
            <Checkbox
              consent
              checked={confirmed}
              onChange={(e) => setConfirmed(e.target.checked)}
              label="I trust every current and future eligible local session of the selected integrations, including client routing, providers, models, transcripts, hooks and shared workers, even when they change."
            />
          ) : (
            <FieldMessage tone="warning">Nothing selected. Saving prevents all session access and turns off pairing.</FieldMessage>
          ))}
        <div className="memory-save">
          <span className="ui-row-help">Saving ends current grants and pending codes. Session exclusions stay in place.</span>
          <Actions align="end">
            <Button onClick={cancel}>Cancel edit</Button>
            <Button
              variant="primary"
              disabled={!dirty || (granting && !confirmed)}
              onClick={() => change({ action: "policy", mode, revision: trust.revision, rules: selected, trustedRecipients: granting && confirmed })}
            >
              Save policy
            </Button>
          </Actions>
        </div>
      </div>
    </fieldset>
  );
}

export function ProjectTrust(props: Controls) {
  const {
    view: { trust, providers },
    editable,
    busy,
  } = props;
  const [editing, setEditing] = useState(!trust.configured);
  const project = trust.configured && trust.mode === "project";
  return (
    <>
      {(!editing || !editable || !trust.configured) && (
        <div className="ui-row">
          <div className="ui-row-text">
            <span className="ui-row-label">{project ? "Project Trusted" : trust.configured ? "Manual" : "Manual until you save a policy"}</span>
            {project && !trust.rules.length && <span className="ui-row-help">No integrations have access.</span>}
            {project &&
              trust.rules.map((rule) => {
                const provider = providers.find((p) => matches(rule, p));
                return (
                  <span className={provider ? "ui-row-help" : "ui-row-help tone-warn"} key={rule.agent}>
                    {provider?.name ?? providerName(rule.agent)} · {provider ? permissions(rule) : "Unavailable or changed. Review before saving again."}
                  </span>
                );
              })}
          </div>
          {!editing && editable && (
            <Button disabled={busy} onClick={() => setEditing(true)}>
              Edit policy
            </Button>
          )}
          {!editable && project && (
            <Confirm
              label="Disable automatic access"
              question="Switch to Manual? This clears integration permissions, active grants and pending codes. Exclusions remain. When the project returns, each session needs your approval."
              confirmLabel="Switch to Manual"
              danger
              disabled={busy}
              onConfirm={() => props.change({ action: "policy", mode: "manual", revision: trust.revision, rules: [], trustedRecipients: false })}
            />
          )}
        </div>
      )}
      {editing && editable && <PolicyEditor {...props} cancel={() => setEditing(false)} />}
    </>
  );
}

const actions: Record<string, string> = {
  manual: "Saved Manual mode",
  project: "Saved Project Trusted mode",
  rule: "Provider permissions",
  grant: "Paired manually",
  inherit: "Inherited access",
  revoke: "Revoked access",
  exclude: "Excluded session",
  restore: "Removed exclusion",
};

export function AccessHistory({ view: { trust, providers }, editable, busy, change }: Controls) {
  const [agent, setAgent] = useState("");
  const [sessionId, setSessionId] = useState("");
  return (
    <>
      <DisclosureRow className="memory-exclusions" label="Session exclusions" meta={trust.exclusions.length}>
        <p>Excluded sessions get no automatic access. You can still approve one in Manual mode.</p>
        {trust.exclusions.map((unit) => (
          <div className="ui-row" key={JSON.stringify([unit.agent, unit.sessionId])}>
            <div className="ui-row-text">
              <span className="ui-row-label">{providerName(unit.agent)}</span>
              <code>{unit.sessionId}</code>
            </div>
            <Confirm
              label="Remove exclusion"
              confirmLabel="Allow inheritance"
              question="This session may immediately inherit project permissions on its next call. Continue?"
              disabled={!editable || busy}
              onConfirm={() => change({ action: "restore", revision: trust.revision, agent: unit.agent, sessionId: unit.sessionId })}
            />
          </div>
        ))}
        {providers.length > 0 && (
          <form
            className="ui-form-row"
            onSubmit={(event) => {
              event.preventDefault();
              if (sessionId.trim() && agent) void change({ action: "exclude", agent, sessionId: sessionId.trim() });
            }}
          >
            <Select
              label="Integration"
              value={agent}
              disabled={busy}
              onChange={(event) => {
                setAgent(event.target.value);
                setSessionId("");
              }}
            >
              <option value="">Select integration</option>
              {providers.map((p) => (
                <option key={p.agent} value={p.agent}>
                  {p.name}
                </option>
              ))}
            </Select>
            <TextField
              label="Full session ID, exactly as shown"
              value={sessionId}
              maxLength={300}
              autoComplete="off"
              disabled={busy}
              onChange={(event) => setSessionId(event.target.value)}
            />
            <Button type="submit" disabled={busy || !sessionId.trim() || !agent}>
              Exclude session
            </Button>
          </form>
        )}
      </DisclosureRow>
      <DisclosureRow className="memory-history" label="Authorization history">
        {!trust.history.length && <p>No authorization changes yet.</p>}
        {trust.history.length > 0 && <p>Most recent first · up to 50 events</p>}
        {trust.history.map((event, index) => (
          <div className="ui-row" key={JSON.stringify([event.at, trust.history.length - index])}>
            <div className="ui-row-text">
              <span className="ui-row-label">
                {actions[event.action] ?? event.action}
                {event.agent && " · " + providerName(event.agent)}
              </span>
              {event.sessionId && <code>{event.sessionId}</code>}
              <span className="ui-row-help">
                {new Date(event.at).toLocaleString()}
                {event.read !== undefined && event.contribute !== undefined && " · " + permissions({ read: event.read, contribute: event.contribute })}
              </span>
            </div>
          </div>
        ))}
      </DisclosureRow>
    </>
  );
}
