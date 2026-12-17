import { useState } from "react";
import type { MemoryRule, SessionMemoryView } from "../../src/api-types.ts";
import type { api } from "./api.ts";
import { Confirm, providerName } from "./settingsParts.tsx";
import { Actions, Button, Checkbox, Disclosure, Notice } from "./ui/index.ts";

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
    <fieldset className="ms-panel ms-revoke memory-policy" disabled={busy}>
      <legend>Authorization mode</legend>
      <div className="memory-options">
        {(["manual", "project"] as const).map((choice) => (
          <label key={choice} className="ui-checkbox">
            <input
              type="radio"
              name="memory-mode"
              value={choice}
              checked={mode === choice}
              onChange={() => {
                setConfirmed(false);
                setMode(choice);
              }}
            />
            {choice === "project" ? "Project Trusted" : "Manual"}
          </label>
        ))}
      </div>
      {mode === "project" ? (
        <>
          <div className="ms-help">
            Eligible sessions inherit access on their next Memory call, including after reconnects and restarts. The client may change models, hooks or workers.
            Connector cannot independently identify these recipients. Forwarding or misrouting can expose data or misattribute findings.
          </div>
          {!providers.length && <p className="ms-empty">No integrations currently qualify for automatic access.</p>}
          {providers.map(({ agent, name, recipient }, i) => (
            <div className="ms-item memory-provider" key={agent}>
              <div className="ms-item-main">
                <strong>{name}</strong>
                <span className="ms-help">{recipient}</span>
              </div>
              <div className="memory-options">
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
          <div className="ms-help">
            Readers see explicitly shared excerpts and unverified findings. Contributions become visible to current and future project readers. Keep private
            material out.
          </div>
          {granting ? (
            <Checkbox
              consent
              checked={confirmed}
              onChange={(e) => setConfirmed(e.target.checked)}
              label="I trust every current and future eligible local session of the selected integrations, including client routing, providers, models, transcripts, hooks and shared workers, even when they change."
            />
          ) : (
            <Notice tone="warning" live={false}>
              Saving with no permissions prevents all session access and turns off pairing.
            </Notice>
          )}
        </>
      ) : (
        <div className="ms-help">Pair each session separately using a code. A replacement connection needs a new approval.</div>
      )}
      <div className="ms-help">Saving ends current grants and pending codes. Session exclusions stay in place.</div>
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
      <div className="ms-item">
        <div className="ms-item-main">
          <strong>{project ? "Project Trusted" : trust.configured ? "Manual" : "Manual until you save a policy"}</strong>
          {project && !trust.rules.length && <span className="ms-help">No integrations have access.</span>}
          {project &&
            trust.rules.map((rule) => {
              const provider = providers.find((p) => matches(rule, p));
              return (
                <span className="ms-help" key={rule.agent}>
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
      </div>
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
      <Disclosure section className="ms-item ms-item-block memory-exclusions" summary={`Session exclusions (${trust.exclusions.length})`}>
        <p className="ms-help">
          Exclusions prevent automatic access after reconnects, restarts and policy changes. You can still approve a session explicitly in Manual mode. To
          exclude a disconnected session, copy its full ID exactly, including case, from the session or its authorization history.
        </p>
        {trust.exclusions.map((unit) => (
          <div className="ms-item" key={JSON.stringify([unit.agent, unit.sessionId])}>
            <div className="ms-item-main">
              <strong>{providerName(unit.agent)}</strong>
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
            className="ms-add"
            onSubmit={(event) => {
              event.preventDefault();
              if (sessionId.trim() && agent) void change({ action: "exclude", agent, sessionId: sessionId.trim() });
            }}
          >
            <label className="ms-field">
              Integration
              <select
                className="ui-input"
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
              </select>
            </label>
            <label className="ms-field">
              Full session ID
              <input
                className="ui-input"
                type="text"
                value={sessionId}
                maxLength={300}
                autoComplete="off"
                disabled={busy}
                onChange={(event) => setSessionId(event.target.value)}
              />
            </label>
            <Button type="submit" disabled={busy || !sessionId.trim() || !agent}>
              Exclude session
            </Button>
          </form>
        )}
      </Disclosure>
      <Disclosure section className="ms-item ms-item-block memory-history" summary="Authorization history">
        {!trust.history.length && <p className="ms-empty">No authorization changes yet.</p>}
        {trust.history.length > 0 && <p className="ms-help">Most recent first · up to 50 events</p>}
        {trust.history.map((event, index) => (
          <div className="ms-item" key={JSON.stringify([event.at, trust.history.length - index])}>
            <div className="ms-item-main">
              <strong>
                {actions[event.action] ?? event.action}
                {event.agent && " · " + providerName(event.agent)}
              </strong>
              {event.sessionId && <code>{event.sessionId}</code>}
              <span className="ms-help">
                {new Date(event.at).toLocaleString()}
                {event.read !== undefined && event.contribute !== undefined && " · " + permissions({ read: event.read, contribute: event.contribute })}
              </span>
            </div>
          </div>
        ))}
      </Disclosure>
    </>
  );
}
