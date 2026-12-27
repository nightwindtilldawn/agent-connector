import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type Ref } from "react";
import { accountSignals, paidLabels, threshold, type PaidSource, type BillingView, type BillingChange } from "../../src/billing-types.ts";
import { AgentLogo } from "./AgentLogo.tsx";
import { ApiBilling } from "./ApiRoute.tsx";
import { api, ApiWriteError } from "./api.ts";
import {
  assessDraft,
  describeRule,
  dollars,
  editDraft,
  keepDraft,
  names,
  recordDraft,
  refreshDrafts,
  startDraft,
  type BillingDraft,
  type Drafts,
} from "./billing-draft.ts";
import type { LeaveGuard } from "./Settings.tsx";
import { Group, PageRefresh, SettingRow } from "./settingsParts.tsx";
import { Actions, Badge, Button, Checkbox, Dialog, Disclosure, FieldMessage, Footnote, Notice, Select, TextField } from "./ui/index.ts";

type Scope = BillingChange["provider"];
const editorId = (scope: Scope) => (scope === null ? "billing-defaults" : "billing-provider-" + scope);
const stopNote = "Saving requests a stop for affected budgeted tasks only.";
type EditorProps = {
  view: BillingView;
  draft: BillingDraft;
  busy: boolean;
  saving?: Scope;
  save: (change: BillingChange) => void;
  discard: (scope: Scope) => void;
  update: (next: BillingDraft) => void;
  remember: (scope: Scope, field: HTMLElement) => void;
  error?: string;
  unverified: boolean;
};

const saveAction = (change: BillingChange | undefined, { save, saving, busy, unverified }: Pick<EditorProps, "save" | "saving" | "busy" | "unverified">) => ({
  subject: JSON.stringify(change),
  busy: !!change && saving === change.provider,
  disabled: !change || unverified || (busy && saving !== change.provider),
  onClick: () => change && save(change),
});

function draftSummary(draft: BillingDraft, { rule, valid }: ReturnType<typeof assessDraft>) {
  const scope = draft.inherit ? "Use global defaults · " : draft.provider === null ? "" : "Override · ";
  return scope + (valid ? describeRule(rule) : names[rule.mode] + " (invalid)");
}

function RuleEditor({ view, draft, busy, saving, save, discard, update, remember, error, unverified }: EditorProps) {
  const status = assessDraft(view, draft);
  const { target: p, current, stale, rule, valid, changed, consent, change } = status;
  const { provider, inherit, mode, monthly, task, percent, sources } = draft;
  const key = provider ?? "billing.defaults";
  const monitored = mode === "monitored",
    providerMode = mode === "provider",
    only = mode === "subscription";
  const disabled = busy || !view.editable || stale;
  const reviewed = stale && current && view.editable ? keepDraft(view, draft) : null;
  const edit = (patch: Parameters<typeof editDraft>[1]) => update(editDraft(draft, patch));
  return (
    <form
      id={editorId(provider)}
      aria-label={p?.name ?? draft.name}
      className="billing-editor"
      onFocusCapture={(e) => remember(provider, e.target)}
      onSubmit={(e) => e.preventDefault()}
    >
      <div className="ui-stack">
        <SettingRow
          id={key + "-effective"}
          label={unverified ? "Last known rule" : "Effective rule"}
          help={current ? (p ? (p.override ? "Override · " : "Global defaults · ") : "") + describeRule(current) : "Provider unavailable"}
        >
          {changed && (
            <span role="status">
              <Badge tone="warning">Unsaved</Badge>
            </span>
          )}
        </SettingRow>
        {stale && (
          <Notice
            tone="warning"
            title={current ? "Billing settings changed" : draft.name + " is unavailable"}
            actions={
              reviewed && (
                <Button disabled={busy} subject={JSON.stringify(reviewed)} onClick={() => update(reviewed)}>
                  Keep draft
                </Button>
              )
            }
          >
            <div>Draft · {draftSummary(draft, status)}</div>
            {current ? "Review the effective rule before keeping this draft or discarding it." : "Refresh to check for this provider or discard the draft."}
          </Notice>
        )}
        {provider !== null && (
          <Checkbox
            name="inherit"
            checked={inherit}
            disabled={disabled}
            label={<span id={key + "-inherit"}>Use global defaults</span>}
            aria-labelledby={key + "-inherit"}
            aria-describedby={key + "-inherit-help"}
            help={<span id={key + "-inherit-help"}>{p?.override ? describeRule(view.rule) : "Follow future changes to the global rule."}</span>}
            onChange={(e) => edit({ inherit: e.target.checked })}
          />
        )}
        {!inherit && (
          <>
            <Checkbox
              name="subscription"
              checked={only}
              disabled={disabled}
              label={<span id={key + "-mode"}>Subscription Only</span>}
              aria-labelledby={key + "-mode"}
              aria-describedby={key + "-mode-help"}
              help={
                <span id={key + "-mode-help"}>
                  {only
                    ? "Require proof of included usage with no paid fallback."
                    : "Strict Budget is the default when unchecked. Provider Managed requires a separate provider override."}
                </span>
              }
              onChange={(e) => edit({ mode: e.target.checked ? "subscription" : "strict" })}
            />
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
                  <Select
                    aria-labelledby={key + "-enforcement"}
                    aria-describedby={key + "-enforcement-help"}
                    value={mode}
                    disabled={disabled}
                    onChange={(e) => edit({ mode: e.target.value === "provider" ? "provider" : e.target.value === "monitored" ? "monitored" : "strict" })}
                  >
                    <option value="strict">Strict Budget</option>
                    <option value="monitored">Monitored Budget</option>
                    {(p?.providerManaged || providerMode) && (
                      <option value="provider" disabled={!p?.providerManaged}>
                        Provider Managed
                      </option>
                    )}
                  </Select>
                </SettingRow>
                {providerMode ? (
                  <Notice tone="warning" live={false}>
                    Applies across {p?.name ?? draft.name} sessions to the operations listed for this provider. The provider may charge for startup or messages,
                    spend credits, bill overages or API usage, or trigger automatic refills. Connector cannot cap charges or recall submitted work. Agent
                    messages and automatic fallback still require separate support and permission.
                  </Notice>
                ) : (
                  <>
                    <div className="billing-fields">
                      <TextField
                        label="Monthly USD"
                        disabled={disabled}
                        inputMode="decimal"
                        value={monthly}
                        onChange={(e) => edit({ monthly: e.target.value })}
                      />
                      <TextField label="Per task USD" disabled={disabled} inputMode="decimal" value={task} onChange={(e) => edit({ task: e.target.value })} />
                      {monitored && (
                        <TextField
                          label="Stop at %"
                          inputMode="numeric"
                          disabled={disabled}
                          value={percent}
                          onChange={(e) => edit({ percent: e.target.value })}
                        />
                      )}
                    </div>
                    {!valid && <FieldMessage tone="warning">Use USD with up to two decimals. The task amount must fit the month. Stop at 1–99%.</FieldMessage>}
                    {monitored && valid && (
                      <div className="ui-row-help">
                        Request a stop near ${dollars(threshold(rule.taskCents, rule.stopPercent))} per task or $
                        {dollars(threshold(rule.monthlyCents, rule.stopPercent))} this month. A smaller remaining allowance lowers the task threshold.
                      </div>
                    )}
                    <div className="billing-fields">
                      {(Object.keys(paidLabels) as PaidSource[]).map((s) => (
                        <Checkbox
                          key={s}
                          disabled={disabled}
                          checked={sources.includes(s)}
                          onChange={(e) => edit({ sources: e.target.checked ? [...sources, s] : sources.filter((x) => x !== s) })}
                          label={paidLabels[s]}
                        />
                      ))}
                    </div>
                    <div className="ui-row-help">
                      Selected sources share one monthly budget per provider. Zero or no selected source blocks paid work. Settings also apply to future
                      compatible connections.
                    </div>
                  </>
                )}
              </>
            )}
          </>
        )}
        {changed && consent && (
          <Notice tone="warning" live={false}>
            <Checkbox
              consent
              name="accept"
              checked={draft.accepted}
              disabled={disabled || !valid}
              onChange={(e) => update({ ...draft, accepted: e.target.checked })}
              label={
                rule.mode === "provider"
                  ? `I accept provider-controlled charges for supported ${p?.name ?? draft.name} operations without a Connector budget, spending limit or automatic stop.`
                  : "I accept that cancellation can be delayed or fail. Monitored spending can exceed my budgets with no guaranteed maximum."
              }
            />
          </Notice>
        )}
        {error && (
          <Notice tone="danger" title="Save not confirmed">
            {error}
          </Notice>
        )}
      </div>
      {changed && (
        <div className="billing-save">
          <Actions>
            <Button wrap variant="primary" {...saveAction(change, { save, saving, busy, unverified })}>
              Save {provider === null ? "defaults" : (p?.name ?? draft.name)}
            </Button>
            <Button subject={JSON.stringify(draft)} disabled={busy} onClick={() => discard(provider)}>
              Discard
            </Button>
          </Actions>
          <span className="ui-field-help">{stopNote}</span>
        </div>
      )}
    </form>
  );
}

// Resolve one scope at a time. A subsequent policy can require a new review or consent after the revision advances.
function LeaveQuestion({
  draft,
  view,
  busy,
  saving,
  save,
  discard,
  stay,
  count,
  unverified,
}: Pick<EditorProps, "draft" | "view" | "busy" | "saving" | "save" | "discard" | "unverified"> & { stay: () => void; count: number }) {
  const initial = useRef<HTMLButtonElement>(null);
  const status = assessDraft(view, draft);
  const { target, current, valid, stale, change } = status;
  const reason = unverified
    ? "Refresh to verify the current rule."
    : !view.editable
      ? "Billing is read only."
      : stale
        ? "Review the changed settings before saving."
        : !valid
          ? "Correct the draft before saving."
          : !change
            ? "Acknowledge the risk in the editor before saving."
            : "";
  return (
    <Dialog
      open
      title="Unsaved billing changes"
      initialFocus={initial}
      onClose={stay}
      footer={
        <Actions align="end">
          <Button ref={initial} onClick={stay}>
            Stay
          </Button>
          <Button variant="danger-quiet" subject={JSON.stringify(draft)} disabled={busy} onClick={() => discard(draft.provider)}>
            Discard
          </Button>
          <Button variant="primary" {...saveAction(change, { save, saving, busy, unverified })}>
            Save
          </Button>
        </Actions>
      }
    >
      <strong>{target?.name ?? draft.name}</strong>
      {count > 1 && <span>{count} unsaved rules. Save or discard this one to review the next.</span>}
      <span>
        {unverified ? "Last known" : "Effective"} · {target && (target.override ? "Override · " : "Global defaults · ")}
        {current ? describeRule(current) : "Provider unavailable"}
      </span>
      <span>Draft · {draftSummary(draft, status)}</span>
      {reason ? <FieldMessage tone="warning">{reason}</FieldMessage> : <span className="ui-row-help">{stopNote}</span>}
    </Dialog>
  );
}

/** The page owns all drafts, even when a provider disappears. Reads and writes are serialized. */
export function BillingSettings({ ref }: { ref: Ref<LeaveGuard> }) {
  const [state, setState] = useState<{ view: BillingView; drafts: Drafts }>();
  const [saving, setSaving] = useState<Scope>();
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [saveError, setSaveError] = useState<{ provider: Scope; text: string }>();
  const [leaving, setLeaving] = useState<() => void>();
  const [focusScope, focusEditor] = useState<Scope>();
  const fields = useRef(new Map<Scope, HTMLElement>());
  const inFlight = useRef(false);
  const busy = loading || saving !== undefined;
  const dirty = state ? [...state.drafts.values()].filter((d) => assessDraft(state.view, d).changed) : [];
  const held = leaving && dirty.at(-1);
  useImperativeHandle(ref, () => (proceed) => {
    if (!dirty.length) proceed();
    else setLeaving((pending) => pending ?? proceed);
  });
  useEffect(() => {
    if (leaving && !dirty.length && !busy) {
      setLeaving(undefined);
      leaving();
    }
  }, [leaving, dirty.length, busy]);

  const apply = useCallback((view: BillingView) => {
    setState((prev) => ({ view, drafts: prev ? refreshDrafts(prev.view, view, prev.drafts) : new Map() }));
    setLoadError("");
    setSaveError(undefined);
  }, []);
  const reload = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true);
      try {
        const data = await api.billing(signal);
        if (signal?.aborted) return false;
        apply(data);
        return true;
      } catch (e) {
        if (!signal?.aborted) setLoadError((e as Error).message);
        return false;
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [apply],
  );
  useEffect(() => {
    const controller = new AbortController();
    void reload(controller.signal);
    return () => controller.abort();
  }, [reload]);

  // Stay can cancel a pending destination while a Save is in flight. Restore the edited field after it is enabled.
  useLayoutEffect(() => {
    if (focusScope === undefined || busy || leaving) return;
    focusEditor(undefined);
    const form = document.getElementById(editorId(focusScope));
    const tab = document.getElementById("settings-tab-billing");
    if (!form) return tab?.focus();
    const section = form.closest("details");
    if (section) section.open = true;
    const field = fields.current.get(focusScope);
    const focus = field && form.contains(field) && !field.matches(":disabled") ? field : form.querySelector<HTMLElement>("input:enabled, button:enabled");
    (focus ?? tab)?.focus();
  }, [focusScope, busy, leaving]);

  async function save(change: BillingChange) {
    if (!state || busy || inFlight.current) return;
    const draft = state.drafts.get(change.provider);
    if (!draft || !state.view.editable || state.view.revision !== change.revision) return;
    inFlight.current = true;
    setSaving(change.provider);
    setSaveError(undefined);
    try {
      const result = await api.changeBilling(change);
      if (!(result.revision > change.revision) || assessDraft(result, draft).changed) throw Error("The new billing rule could not be confirmed.");
      apply(result);
      if (!leaving) focusEditor(change.provider);
    } catch (e) {
      // A refusal can mean a concurrent edit. Read the new effective value without retrying a write.
      // On a connection failure we also need to find out whether the write took effect.
      setLeaving(undefined);
      await reload();
      setSaveError({
        provider: change.provider,
        text: e instanceof ApiWriteError ? e.message : "Check the effective rule before retrying. " + (e as Error).message,
      });
      focusEditor(change.provider);
    } finally {
      inFlight.current = false;
      setSaving(undefined);
    }
  }

  const refresh = (
    <PageRefresh
      label="Refresh usage and billing"
      busy={loading}
      disabled={busy}
      refresh={async () => {
        if (inFlight.current) return false;
        inFlight.current = true;
        try {
          return await reload();
        } finally {
          inFlight.current = false;
        }
      }}
      progress="Reading usage and billing…"
      done="Usage and billing updated."
    />
  );
  const problem = loadError && (
    <Notice tone="danger" title="Usage and billing not updated">
      {loadError} {saveError && "Refresh to verify the current rule before saving again."}
    </Notice>
  );
  if (!state)
    return (
      <div className="ms-page billing-page">
        {refresh}
        {problem || <Footnote>Loading billing settings…</Footnote>}
      </div>
    );

  const { view, drafts } = state;
  const unverified = !!loadError && !!saveError;
  const clearError = (scope: Scope) => {
    if (!unverified && saveError?.provider === scope) setSaveError(undefined);
  };
  const discard = (scope: Scope) => {
    if (busy || inFlight.current) return;
    const next = new Map(drafts);
    next.delete(scope);
    setState({ view, drafts: next });
    clearError(scope);
    if (!leaving) focusEditor(scope);
  };
  const props = { view, busy, saving, save, discard, unverified };
  const editor = (draft: BillingDraft) => (
    <RuleEditor
      {...props}
      draft={draft}
      error={saveError?.provider === draft.provider ? saveError.text : undefined}
      remember={(scope, field) => fields.current.set(scope, field)}
      update={(next) => {
        if (busy || inFlight.current) return;
        setState({ view, drafts: recordDraft(drafts, next) });
        if (draft.basis === null && next.basis !== null) focusEditor(next.provider);
        clearError(next.provider);
      }}
    />
  );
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
        provider, uncheck Use global defaults and Subscription Only, then select Provider Managed, acknowledge the risk and save. For Grok Build and Antigravity
        CLI, select a reviewed release in Agents first. Each session also requires your trust. DeepSeek Harness and Antigravity Desktop replies, Claude memory
        tasks and hosted Grok turns through AppContainer stay blocked. You can still read sessions and collect pull replies.
      </Notice>
      <Group
        id="billing-default"
        title="Global defaults"
        help="Each provider follows these settings unless it has an override. Provider Managed is available only as an override."
      >
        {editor(drafts.get(null) ?? startDraft(view))}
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
          const draft = drafts.get(p.id) ?? startDraft(view, p);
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
              meta={`${p.override ? "Override" : "Default"} · ${names[r.mode]}${assessDraft(view, draft).changed ? " · Unsaved" : ""}`}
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
                {p.pending} pending
              </p>
              {p.gateway && (
                <p className="billing-usage ui-row-help">
                  Gateway estimate ${(p.gateway.estimatedMicros / 1_000_000).toFixed(2)} · Provider statement{" "}
                  {p.gateway.providerCents === null ? "pending" : "$" + dollars(p.gateway.providerCents)} · Applied to budget ${dollars(p.gateway.budgetCents)}
                </p>
              )}
              {p.gateway?.paused ? (
                <Notice tone="warning">New spending is paused. Check the provider total or conflicting usage records.</Notice>
              ) : (
                p.blocked && <Notice tone="warning">Paid starts paused pending reliable usage or settlement. A breached guarantee requires review.</Notice>
              )}
              {editor(draft)}
            </Disclosure>
          );
        })}
        {dirty
          .filter((d) => d.provider !== null && !view.providers.some((p) => p.id === d.provider))
          .map((draft) => (
            <div key={draft.provider}>{editor(draft)}</div>
          ))}
      </Group>
      <ApiBilling editable={view.editable} />
      {held && (
        <LeaveQuestion
          key={editorId(held.provider)}
          {...props}
          draft={held}
          count={dirty.length}
          stay={() => {
            setLeaving(undefined);
            focusEditor(held.provider);
          }}
        />
      )}
      <Footnote>Usage is a snapshot. Agent Connector never buys credits.</Footnote>
    </div>
  );
}
