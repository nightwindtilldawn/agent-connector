import { useCallback, useEffect, useState } from "react";
import { accountSignals, paidLabels, threshold, type Rule, type PaidSource, type BillingView, type BillingChange } from "../../src/billing-types.ts";
import { AgentLogo } from "./AgentLogo.tsx";
import { api } from "./api.ts";
import { Group, SettingRow, Switch } from "./settingsParts.tsx";

const names = { subscription: "Subscription Only", strict: "Strict Budget", monitored: "Monitored Budget", provider: "Provider Managed" };
const dollars = (n: number) => (n / 100).toFixed(2);
function parseAmount(text: string) {
  const [whole, decimals = ""] = text.split(".");
  return /^\d{1,10}(?:\.\d{1,2})?$/.test(text) ? Number(whole) * 100 + Number(decimals.padEnd(2, "0")) : NaN;
}
type Provider = BillingView["providers"][number];
type EditorProps = { view: BillingView; provider?: Provider; busy: boolean; save: (v: BillingChange) => void };
function RuleEditor({ view, provider: p, busy, save }: EditorProps) {
  const key = p?.id ?? "default";
  const initial = p?.override ?? view.rule;
  const [inherit, setInherit] = useState(!!p && !p.override);
  const [mode, setMode] = useState(initial.mode);
  const [monthly, setMonthly] = useState(dollars(initial.monthlyCents));
  const [task, setTask] = useState(dollars(initial.taskCents));
  const [percent, setPercent] = useState(String(initial.stopPercent));
  const [sources, setSources] = useState(initial.sources);
  const [risk, setRisk] = useState(false);
  const monitored = mode === "monitored",
    providerMode = mode === "provider",
    only = mode === "subscription";
  const rule: Rule = providerMode
    ? { mode, monthlyCents: 0, taskCents: 0, stopPercent: 80, sources: [] }
    : { mode, monthlyCents: parseAmount(monthly), taskCents: parseAmount(task), stopPercent: Number(percent), sources };
  const changed = inherit ? !!p?.override : (!!p && !p.override) || JSON.stringify(rule) !== JSON.stringify(initial);
  const valid = providerMode
    ? !!p?.providerManaged
    : Number.isSafeInteger(rule.monthlyCents) && Number.isSafeInteger(rule.taskCents) && rule.taskCents <= rule.monthlyCents && /^[1-9]\d?$/.test(percent);
  const disabled = busy || !view.editable;
  const delegate = !inherit && providerMode;
  const ack = inherit ? view.rule.mode === "monitored" : monitored || delegate;
  return (
    <form
      className="billing-editor"
      onSubmit={(e) => {
        e.preventDefault();
        if (disabled || !changed || (!inherit && !valid) || (ack && !risk)) return;
        save({
          provider: p?.id ?? null,
          revision: view.revision,
          rule: inherit ? null : rule,
          ...(delegate ? { acceptProviderBilling: true as const } : ack ? { acceptOvershoot: true as const } : {}),
        });
      }}
    >
      {p && (
        <SettingRow id={key + "-inherit"} label="Use global defaults" help={names[view.rule.mode]}>
          <Switch
            checked={inherit}
            labelledBy={key + "-inherit"}
            disabled={disabled}
            onChange={(v) => {
              setInherit(v);
              setRisk(false);
            }}
          />
        </SettingRow>
      )}
      {!inherit && (
        <>
          <SettingRow
            id={key + "-mode"}
            label="Subscription Only"
            help={
              only
                ? "Require proof of included usage with no paid fallback."
                : "Strict Budget is the default when off. Provider Managed requires a separate provider override."
            }
          >
            <span className="switch-wrap">
              {only ? "On" : "Off"}
              <Switch
                checked={only}
                disabled={disabled}
                labelledBy={key + "-mode"}
                describedBy={key + "-mode-help"}
                onChange={(v) => {
                  setMode(v ? "subscription" : "strict");
                  setRisk(false);
                  if (v) {
                    setMonthly("0.00");
                    setTask("0.00");
                    setSources([]);
                    setPercent("80");
                  }
                }}
              />
            </span>
          </SettingRow>
          {!only && (
            <>
              <SettingRow
                id={key + "-enforcement"}
                label="Enforcement"
                help={
                  providerMode
                    ? "The provider controls billing. Connector cannot meter charges, cap spending or guarantee cancellation."
                    : monitored
                      ? "Uses estimates to request a stop. Charges can exceed both budgets."
                      : "Requires a provider guarantee for the full cost of each turn, including retries."
                }
              >
                <select
                  className="ms-input"
                  aria-labelledby={key + "-enforcement"}
                  value={mode}
                  disabled={disabled}
                  onChange={(e) => {
                    setMode(e.target.value === "provider" ? "provider" : e.target.value === "monitored" ? "monitored" : "strict");
                    setRisk(false);
                  }}
                >
                  <option value="strict">Strict Budget</option>
                  <option value="monitored">Monitored Budget</option>
                  {p && (p.providerManaged || providerMode) && (
                    <option value="provider" disabled={!p.providerManaged}>
                      Provider Managed
                    </option>
                  )}
                </select>
              </SettingRow>
              {providerMode ? (
                <p className="ms-notice tone-warn">
                  Applies to supported queues for all {p?.name} sessions, including agent messages, replies and automatic native fallback for pending pull
                  replies. The account in use at execution may spend credits, incur overage or API charges, or trigger a provider auto-refill. Connector cannot
                  recall submitted work when you change settings.
                </p>
              ) : (
                <>
                  <div className="billing-fields">
                    <label>
                      Monthly USD
                      <input className="ms-input" disabled={disabled} inputMode="decimal" value={monthly} onChange={(e) => setMonthly(e.target.value)} />
                    </label>
                    <label>
                      Per task USD
                      <input className="ms-input" disabled={disabled} inputMode="decimal" value={task} onChange={(e) => setTask(e.target.value)} />
                    </label>
                    {monitored && (
                      <label>
                        Stop at %
                        <input className="ms-input" inputMode="numeric" disabled={disabled} value={percent} onChange={(e) => setPercent(e.target.value)} />
                      </label>
                    )}
                  </div>
                  {!valid && (
                    <p className="ms-help tone-warn" role="alert">
                      Use USD with up to two decimals. The task amount must fit the month. Stop at 1–99%.
                    </p>
                  )}
                  {monitored && valid && (
                    <p className="ms-help">
                      Request a stop near ${dollars(threshold(rule.taskCents, rule.stopPercent))} per task or $
                      {dollars(threshold(rule.monthlyCents, rule.stopPercent))} this month. A smaller remaining allowance lowers the task threshold.
                    </p>
                  )}
                  <div className="billing-fields">
                    {(Object.keys(paidLabels) as PaidSource[]).map((s) => (
                      <label key={s}>
                        <input
                          type="checkbox"
                          disabled={disabled}
                          checked={sources.includes(s)}
                          onChange={(e) => setSources(e.target.checked ? [...sources, s] : sources.filter((x) => x !== s))}
                        />
                        {paidLabels[s]}
                      </label>
                    ))}
                  </div>
                  <p className="ms-help">
                    Selected sources share one monthly budget per provider. Zero or no selected source blocks paid work. Settings also apply to future
                    compatible connections.
                  </p>
                </>
              )}
            </>
          )}
        </>
      )}
      {changed && ack && (
        <label className="ms-notice tone-warn">
          <input type="checkbox" checked={risk} disabled={disabled} onChange={(e) => setRisk(e.target.checked)} />{" "}
          {delegate
            ? "I authorize provider-controlled charges for these queues without a Connector budget, spending limit or automatic stop."
            : "I accept that cancellation can be delayed or fail. Monitored spending can exceed my budgets with no guaranteed maximum."}
        </label>
      )}
      {changed && (
        <div className="ms-actions start">
          <button className="ms-button primary" type="submit" disabled={disabled || (!inherit && !valid) || (ack && !risk)}>
            Save {p ? p.name : "defaults"}
          </button>
          <span className="ms-help">Saving requests a stop for affected budgeted tasks only.</span>
        </div>
      )}
    </form>
  );
}
export function BillingSettings() {
  const [view, setView] = useState<BillingView>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const reload = useCallback(async (signal?: AbortSignal) => {
    setBusy(true);
    try {
      const data = await api.billing(signal);
      if (!signal?.aborted) {
        setView(data);
        setError("");
      }
    } catch (e) {
      if (!signal?.aborted) setError((e as Error).message);
    } finally {
      if (!signal?.aborted) setBusy(false);
    }
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    void reload(controller.signal);
    return () => controller.abort();
  }, [reload]);
  async function change(change: BillingChange) {
    if (busy) return;
    setBusy(true);
    try {
      setView(await api.changeBilling(change));
      setError("");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  if (error)
    return (
      <div className="ms-page">
        <p className="ms-notice tone-danger" role="alert">
          {error}
        </p>
        <div className="ms-actions start">
          <button type="button" className="ms-button" disabled={busy} onClick={() => reload()}>
            Reload billing settings
          </button>
        </div>
      </div>
    );
  if (!view)
    return (
      <p className="ms-help" role="status">
        Loading billing settings…
      </p>
    );
  const props = { view, busy, save: change };
  const amount = (rule: Rule) =>
    rule.mode === "subscription" || rule.mode === "provider" ? "" : ` · $${dollars(rule.taskCents)} per task · $${dollars(rule.monthlyCents)} monthly`;
  return (
    <div className="ms-page billing-page" aria-busy={busy}>
      {!view.editable && <p className="ms-notice">Read only. Use the desktop app to change billing settings.</p>}
      <p className="ms-notice tone-warn">
        Native messages, replies and queued Codex answers currently require Provider Managed for each eligible recipient. To enable a queue, expand its
        provider, turn off Use global defaults and Subscription Only, then select Provider Managed, acknowledge the risk and save. DeepSeek and Antigravity
        sends, Claude memory tasks and hosted Grok remain blocked in every mode. Reading sessions and collecting pull replies stay available.
      </p>
      <Group
        id="billing-default"
        title="Global defaults"
        help="Each provider follows these settings unless it has an override. Provider Managed is available only as an override."
      >
        <RuleEditor key={view.revision} {...props} />
      </Group>
      <p className="ms-notice">
        Provider Managed requires explicit permission under a supported provider. Its charges are outside the budget totals. External apps control their own
        spending. Experiment restrictions stay in force.
      </p>
      <Group
        id="billing-providers"
        title="Providers"
        help={"Charges and outstanding reservations in USD for " + view.month + " (UTC). Open a provider to review support or set an override."}
      >
        {view.providers.map((p) => {
          const r = p.override ?? view.rule;
          return (
            <details key={p.id} className="billing-provider">
              <summary>
                <span className="billing-name">
                  <AgentLogo agent={p.id} size={16} />
                  {p.name}
                </span>
                <span>
                  {p.override ? "Override" : "Default"} · {names[r.mode]}
                </span>
              </summary>
              <div className="ms-help">{p.notes.join(" ")}</div>
              <div className="ms-help">
                {p.strict.length ? "Guaranteed ceilings for " + p.strict.map((s) => paidLabels[s]).join(", ") + "." : "No guaranteed paid ceiling."}{" "}
                {p.monitored.length
                  ? "Monitoring available for " + p.monitored.map((s) => paidLabels[s]).join(", ") + "."
                  : "No task-level budget monitoring or cancellation."}
              </div>
              <p className="ms-help">{p.providerManaged ? "Provider Managed is available for supported queues." : "Provider Managed is unavailable."}</p>
              {p.snapshot && (
                <p className="ms-help">
                  Account snapshot from {new Date(p.snapshot.observedAt).toLocaleString()} · {accountSignals[p.snapshot.signal]}. This cannot verify how a
                  particular turn will be billed.
                </p>
              )}
              <p className="billing-usage ms-help">
                {p.usage.map((w) => w.name + " " + w.usedPercent + "% used · ")}${dollars(p.charged)} budgeted charges · ${dollars(p.reserved)} reserved ·{" "}
                {p.pending} pending{amount(r)}
              </p>
              {p.blocked && (
                <p role="status" className="ms-notice tone-warn">
                  Paid starts paused pending reliable usage or settlement. A breached guarantee requires review.
                </p>
              )}
              <RuleEditor key={view.revision} {...props} provider={p} />
            </details>
          );
        })}
      </Group>
      <div className="ms-actions start">
        <button className="ms-button" type="button" disabled={busy} onClick={() => reload()}>
          Refresh
        </button>
        <span className="ms-help">Usage is a snapshot. Agent Connector never buys credits.</span>
      </div>
    </div>
  );
}
