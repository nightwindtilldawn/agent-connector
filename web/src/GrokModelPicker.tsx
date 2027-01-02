import { modelCost, modelName, modelGroup } from "../../src/grok-model-info.ts";
import { useState, useContext } from "react";
import type { NativeReleaseView } from "../../src/api-types.ts";
import { api } from "./api.ts";
import { AgentLogo } from "./AgentLogo.tsx";
import { UsageContext, Period } from "./AgentUsage.tsx";
import { amount, aggregate } from "./agent-usage.ts";
import { SessionInfo } from "./AgentWorkspace.tsx";
import { nativeModes, preview, group, type resolveChoice, type Draft, type Choice } from "./release-choice.ts";
import { Button, CopyField, Disclosure, FieldMessage, Picker, TeamIcon, CheckIcon } from "./ui/index.ts";

const descriptions: Record<string, string> = {
  team: "Can lead, work or review.",
  owner: "Just you and the agent.",
  collaboration: "Messages with approved agents.",
  coding: "Review each file request.",
  trial: "One supervised attempt.",
};
const logo = (id: string) =>
  ({ gpt: "codex", claude: "claude", gemini: "gemini", composer: "composer", deepseek: "deepseek", muse: "muse", grok: "grok" })[id.split("-")[0]];
const sources = { grok: "Grok", external: "Third-party", unknown: "Check plan" };
const coverage = {
  grok: "Eligible plans use allowance first.",
  external: "Billed separately from the Grok subscription.",
  unknown: "Check your plan. Coverage is unverified.",
};

// Models on one installation can have different review deadlines. Show the
// first expiry here, then the exact model's deadline in Integration details.
function setupDetail(c: Choice, candidates: Choice[]) {
  const dates = candidates.filter((other) => group(other) === group(c)).map((other) => other.expires);
  const earliest = Math.min(...dates);
  const label = dates.some((date) => date !== earliest) ? "First review expires " : "Reviewed until ";
  return [c.workspace.split(/[\\/]/).at(-1)?.slice(0, 32), "…" + c.account.slice(-6), "v" + c.version, label + new Date(earliest).toLocaleString()].join(" · ");
}

export function ReleaseFields({
  releases,
  choice,
  agent,
  disabled,
  setBusy,
  change,
}: {
  releases: NativeReleaseView;
  choice: ReturnType<typeof resolveChoice>;
  agent: string;
  disabled: boolean;
  setBusy: (v: boolean) => void;
  change: (draft: Draft) => void;
}) {
  const { usage } = useContext(UsageContext);
  const { startup, revision } = releases;
  const { allowed, state, modes, candidates, scope, locked, chosen } = choice;
  const { mode, model, setup } = state;
  const groups = [...new Map(candidates.map((c) => [group(c), c])).values()];
  const anchor = locked ? chosen : scope[0];
  const grok = agent === "grok";
  const blocked = disabled || locked;
  const [catalog, setCatalog] = useState<{ setup: string; models: string[] }>();
  const [loading, setLoading] = useState(false),
    [error, setError] = useState("");
  const names = locked
    ? chosen
      ? [chosen.model]
      : []
    : [...new Set([...scope.map((c) => c.model), ...(anchor?.mode && catalog?.setup === setup && !startup?.enabled ? catalog.models : [])])];
  const labels = names.map(modelName);
  const source = model ? modelGroup(model) : modelGroup(names[0] ?? "grok-0");
  const rows = usage?.models.filter((m) => m.agent === (grok ? "grok-acp" : agent)) ?? [];
  const needsReview = !locked && anchor && model && !chosen;
  async function discover() {
    if (!anchor?.mode || blocked || loading || startup?.enabled) return;
    setLoading(true);
    setBusy(true);
    setError("");
    try {
      const { models } = await api.accountModels(revision, anchor.id);
      setCatalog({ setup, models });
      if (needsReview && !models.includes(model)) change({ ...state, model: "" });
    } catch (e) {
      setCatalog(undefined);
      if (needsReview) change({ ...state, model: "" });
      setError((e as Error).message);
    } finally {
      setBusy(false);
      setLoading(false);
    }
  }
  return (
    <>
      <div className="agent-heading">
        {grok ? "Model source" : "Session setup"}
        <Period />
      </div>
      {grok && (
        <div className="agent-sources">
          {(Object.keys(sources) as (keyof typeof sources)[]).map((key) => {
            const ids = names.filter((id) => modelGroup(id) === key);
            if (key === "unknown" && !ids.length) return null;
            const stats = aggregate(rows.filter((r) => modelGroup(r.model) === key));
            const latest = usage?.cursorReading;
            return (
              <Button
                key={key}
                aria-pressed={source === key}
                className={"agent-source agent-source-" + key}
                disabled={blocked || !ids.length}
                onClick={() => {
                  if (key !== source) change({ ...state, model: ids[0] });
                }}
              >
                {key === "external" ? (
                  <span className="agent-stack">
                    {["claude", "codex", "gemini"].map((a) => (
                      <AgentLogo key={a} agent={a} />
                    ))}
                  </span>
                ) : (
                  <AgentLogo agent={key === "grok" ? "grok" : "composer"} size={24} />
                )}
                <span>
                  <strong>{sources[key]}</strong>
                  <small>
                    {stats
                      ? amount(stats.tokens) + " tokens"
                      : !ids.length
                        ? "No models loaded"
                        : latest && modelGroup(latest.model) === key
                          ? "Latest · " + amount(latest.input + latest.output) + " tokens"
                          : "Usage unavailable"}
                  </small>
                </span>
                <span className="agent-check">{key === source && <CheckIcon />}</span>
              </Button>
            );
          })}
        </div>
      )}
      {!locked && groups.length > 1 && (
        <Picker
          label="Account and workspace"
          name="grok-setup"
          value={setup}
          placeholder="Choose account and workspace"
          disabled={disabled}
          options={groups.map((c, i) => ({
            id: group(c),
            label: "Setup " + (i + 1) + " · " + c.tenant,
            detail: setupDetail(c, candidates),
          }))}
          onChange={(id) => change(preview(allowed, revision, mode, id))}
        />
      )}
      <div className="agent-fields">
        <div>
          <strong>Model</strong>
          <Picker
            name="grok-model"
            label="Model"
            disabled={blocked || !anchor || !names.length}
            value={anchor ? model : ""}
            placeholder={names.length ? "Choose a model" : "Unavailable"}
            options={names
              .filter((id) => !grok || modelGroup(id) === source)
              .map((id) => {
                const stats = aggregate(rows.filter((r) => r.model === id));
                return {
                  id,
                  label: labels.indexOf(modelName(id)) === labels.lastIndexOf(modelName(id)) ? modelName(id) : id,
                  icon: <AgentLogo agent={logo(id) ?? agent} />,
                  detail: stats ? amount(stats.tokens) + " tokens" : undefined,
                };
              })}
            onChange={(id) => change({ ...state, model: id })}
          />
          <small>{grok && model ? coverage[source] : "Each message may incur charges."}</small>
        </div>
        <div>
          <strong>
            Session type <SessionInfo />
          </strong>
          <Picker
            name="grok-mode"
            label="Session type"
            value={mode}
            disabled={blocked || !modes.length}
            placeholder="Unavailable"
            options={Object.entries(nativeModes)
              .filter(([id]) => (locked ? id === mode : modes.some((m) => m === id)))
              .map(([id, label]) => ({ id, label, detail: descriptions[id], icon: <TeamIcon /> }))}
            onChange={(id) => {
              setError("");
              change(preview(allowed, revision, id));
            }}
          />
          <small>
            {descriptions[mode] ?? "No reviewed session available."} {!modes.includes("team") && mode !== "team" && "Team requires a separate review."}
          </small>
        </div>
      </div>
      {!locked && anchor?.mode && releases.canListModels && !startup?.enabled && (
        <div className="agent-discover">
          <Button variant="quiet" size="sm" disabled={disabled && !loading} busy={loading} subject={anchor.id} onClick={discover}>
            {catalog?.setup === setup ? "Refresh account models" : "Load account models"}
          </Button>
          <small>Only reviewed models can start.</small>
        </div>
      )}
      {error && <FieldMessage tone="danger">{error}</FieldMessage>}
      {needsReview && grok && anchor.mode && (
        <>
          <FieldMessage tone="warning">{modelCost(model)}</FieldMessage>
          <FieldMessage tone="info">
            {modelName(model)} needs a separate review for {nativeModes[anchor.mode]}.
          </FieldMessage>
          <Disclosure summary="How to review this model">
            <p>
              Quit Agent Connector. Run this in PowerShell from the Agent Connector project folder. Check the account and workspace before confirming, then
              restart the app.
            </p>
            <CopyField
              label="Review command"
              value={
                "node experiments/grok-acp/grok-setup.mjs review " +
                anchor.mode +
                " --model " +
                model +
                " --client '" +
                anchor.installation.replaceAll("'", "''") +
                "' --workspace '" +
                anchor.workspace.replaceAll("'", "''") +
                "'"
              }
            />
          </Disclosure>
        </>
      )}
    </>
  );
}
