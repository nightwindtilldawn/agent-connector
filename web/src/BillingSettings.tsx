import { useCallback, useEffect, useState } from "react";
import { accountSignals, paidLabels, threshold, type Rule, type PaidSource, type BillingView, type BillingChange } from "../../src/billing-types.ts";
import { AgentLogo } from "./AgentLogo.tsx";
import { ApiBilling } from "./ApiRoute.tsx";
import { api } from "./api.ts";
import { Group, PageRefresh, SettingRow, Switch } from "./settingsParts.tsx";
import { Button, Checkbox, Disclosure, FieldMessage, Footnote, Notice } from "./ui/index.ts";

const names = { subscription: "Subscription Only", strict: "Strict Budget", monitored: "Monitored Budget", provider: "Provider Managed" };
const dollars = (n: number) => (n / 100).toFixed(2);
function parseAmount(text: string) {
  const [whole, decimals = ""] = text.split(".");
  return /^\d{1,10}(?:\.\d{1,2})?$/.test(text) ? Number(whole) * 100 + Number(decimals.padEnd(2, "0")) : NaN;
}
type Provider = BillingView["providers"][number];
/** `error`: why this editor's last save failed; what was entered stays. */
type EditorProps = { view: BillingView; provider?: Provider; busy: boolean; save: (v: BillingChange) => void; error?: string };
function RuleEditor({ view, provider: p, busy, save, error }: EditorProps) {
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
            state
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
            <Switch
              checked={only}
              state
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
                  className="ui-input"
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
                <Notice tone="warning" live={false}>
                  Applies across {p?.name} sessions to the operations listed for this provider. The provider may charge for startup or messages, spend credits,
                  bill overages or API usage, or trigger automatic refills. Connector cannot cap charges or recall submitted work. Agent messages and automatic
                  fallback still require separate support and permission.
                </Notice>
              ) : (
                <>
                  <div className="billing-fields">
                    <label>
                      Monthly USD
                      <input className="ui-input" disabled={disabled} inputMode="decimal" value={monthly} onChange={(e) => setMonthly(e.target.value)} />
                    </label>
                    <label>
                      Per task USD
                      <input className="ui-input" disabled={disabled} inputMode="decimal" value={task} onChange={(e) => setTask(e.target.value)} />
                    </label>
                    {monitored && (
                      <label>
                        Stop at %
                        <input className="ui-input" inputMode="numeric" disabled={disabled} value={percent} onChange={(e) => setPercent(e.target.value)} />
                      </label>
                    )}
                  </div>
                  {!valid && <FieldMessage tone="warning">Use USD with up to two decimals. The task amount must fit the month. Stop at 1–99%.</FieldMessage>}
                  {monitored && valid && (
                    <p className="ui-row-help">
                      Request a stop near ${dollars(threshold(rule.taskCents, rule.stopPercent))} per task or $
                      {dollars(threshold(rule.monthlyCents, rule.stopPercent))} this month. A smaller remaining allowance lowers the task threshold.
                    </p>
                  )}
                  <div className="billing-fields">
                    {(Object.keys(paidLabels) as PaidSource[]).map((s) => (
                      <Checkbox
                        key={s}
                        disabled={disabled}
                        checked={sources.includes(s)}
                        onChange={(e) => setSources(e.target.checked ? [...sources, s] : sources.filter((x) => x !== s))}
                        label={paidLabels[s]}
                      />
                    ))}
                  </div>
                  <p className="ui-row-help">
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
        <Notice tone="warning" live={false}>
          <Checkbox
            consent
            checked={risk}
            disabled={disabled}
            onChange={(e) => setRisk(e.target.checked)}
            label={
              delegate
                ? `I accept provider-controlled charges for supported ${p?.name} operations without a Connector budget, spending limit or automatic stop.`
                : "I accept that cancellation can be delayed or fail. Monitored spending can exceed my budgets with no guaranteed maximum."
            }
          />
        </Notice>
      )}
      {error && (
        <Notice tone="danger" title="Not saved">
          {error}
        </Notice>
      )}
      {changed && (
        <div className="billing-save">
          <Button variant="primary" type="submit" disabled={disabled || (!inherit && !valid) || (ack && !risk)}>
            Save {p ? p.name : "defaults"}
          </Button>
          <span className="ui-field-help">Saving requests a stop for affected budgeted tasks only.</span>
        </div>
      )}
    </form>
  );
}
/**
 * Usage & Billing. The page reads the billing state when it opens; the refresh in the header reads it again
 * (PageRefresh). A refresh keeps what is being typed in an editor unless the saved settings changed, and a
 * failed refresh or save keeps the page as it was and says why.
 */
export function BillingSettings() {
  const [view, setView] = useState<BillingView>();
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState("");
  // Which editor's save failed (null: the global defaults), and why.
  const [saveError, setSaveError] = useState<{ provider: string | null; text: string }>();
  const reload = useCallback(async (signal?: AbortSignal) => {
    setBusy(true);
    setLoading(true);
    try {
      const data = await api.billing(signal);
      if (signal?.aborted) return false;
      setView(data);
      setLoadError("");
      setSaveError(undefined);
      return true;
    } catch (e) {
      if (!signal?.aborted) setLoadError((e as Error).message);
      return false;
    } finally {
      if (!signal?.aborted) {
        setBusy(false);
        setLoading(false);
      }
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
    setSaveError(undefined);
    try {
      setView(await api.changeBilling(change));
      setLoadError("");
    } catch (e) {
      setSaveError({ provider: change.provider, text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  }
  const refresh = (
    <PageRefresh
      label="Refresh usage and billing"
      busy={loading}
      disabled={busy}
      refresh={() => reload()}
      progress="Reading usage and billing…"
      done="Usage and billing updated."
    />
  );
  const problem = loadError && (
    <Notice tone="danger" title="Usage and billing not updated">
      {loadError}
    </Notice>
  );
  if (!view)
    return (
      <div className="ms-page billing-page">
        {refresh}
        {problem || <Footnote>Loading billing settings…</Footnote>}
      </div>
    );
  const props = { view, busy, save: change };
  const errorFor = (provider: string | null) => (saveError?.provider === provider ? saveError.text : undefined);
  const amount = (rule: Rule) =>
    rule.mode === "subscription" || rule.mode === "provider" ? "" : ` · $${dollars(rule.taskCents)} per task · $${dollars(rule.monthlyCents)} monthly`;
  return (
    <div className="ms-page billing-page" aria-busy={busy}>
      {refresh}
      {problem}
      {!view.editable && (
        <Notice tone="neutral" live={false}>
          Read only. Use the desktop app to change billing settings.
        </Notice>
      )}
      <Notice tone="warning" live={false}>
        Native messages, replies and queued Codex answers currently require Provider Managed for each eligible recipient. To enable a queue, expand its
        provider, turn off Use global defaults and Subscription Only, then select Provider Managed, acknowledge the risk and save. For Grok Build and
        Antigravity CLI, select a reviewed release in Agents first. Each session also requires your trust. DeepSeek Harness and Antigravity Desktop replies,
        Claude memory tasks and hosted Grok turns through AppContainer stay blocked. You can still read sessions and collect pull replies.
      </Notice>
      <Group
        id="billing-default"
        title="Global defaults"
        help="Each provider follows these settings unless it has an override. Provider Managed is available only as an override."
      >
        <RuleEditor key={view.revision} {...props} error={errorFor(null)} />
      </Group>
      <Notice tone="info" live={false}>
        Provider Managed requires explicit permission under a supported provider. Its charges are outside the budget totals. External apps control their own
        spending. Experiment restrictions stay in force.
      </Notice>
      <Group
        id="billing-providers"
        title="Providers"
        help={"Charges and outstanding reservations in USD for " + view.month + " (UTC). Open a provider to review support or set an override."}
      >
        {view.providers.map((p) => {
          const r = p.override ?? view.rule;
          return (
            <Disclosure
              key={p.id}
              section
              className="billing-provider"
              summary={
                <span className="billing-name">
                  <AgentLogo agent={p.id} size={16} />
                  {p.name}
                </span>
              }
              meta={`${p.override ? "Override" : "Default"} · ${names[r.mode]}`}
            >
              <p className="ui-row-help">{p.notes.join(" ")}</p>
              <p className="ui-row-help">
                {p.strict.length ? "Guaranteed ceilings for " + p.strict.map((s) => paidLabels[s]).join(", ") + "." : "No guaranteed paid ceiling."}{" "}
                {p.monitored.length
                  ? "Monitoring available for " + p.monitored.map((s) => paidLabels[s]).join(", ") + "."
                  : "No task-level budget monitoring or cancellation."}
              </p>
              <p className="ui-row-help">
                {p.providerManaged ? "Provider Managed is available for the supported operations above." : "Provider Managed is unavailable."}
              </p>
              {p.snapshot && (
                <p className="ui-row-help">
                  Account snapshot from {new Date(p.snapshot.observedAt).toLocaleString()} · {accountSignals[p.snapshot.signal]}. This cannot verify how a
                  particular turn will be billed.
                </p>
              )}
              <p className="billing-usage ui-row-help">
                {p.usage.map((w) => w.name + " " + w.usedPercent + "% used · ")}${dollars(p.charged)} budgeted charges · ${dollars(p.reserved)} reserved ·{" "}
                {p.pending} pending{amount(r)}
              </p>
              {p.blocked && <Notice tone="warning">Paid starts paused pending reliable usage or settlement. A breached guarantee requires review.</Notice>}
              <RuleEditor key={view.revision} {...props} provider={p} error={errorFor(p.id)} />
            </Disclosure>
          );
        })}
      </Group>
      <ApiBilling editable={view.editable} />
      <Footnote>Usage is a snapshot. Agent Connector never buys credits.</Footnote>
    </div>
  );
}
