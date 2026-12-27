import { modelCost, modelGroup, modelGroups, modelName } from "../../src/grok-model-info.ts";
import { useState } from "react";
import type { NativeReleaseView } from "../../src/api-types.ts";
import { api } from "./api.ts";
import { Actions, Button, CardHelp, CopyField, Disclosure, FieldMessage, Select } from "./ui/index.ts";

export const nativeModes = {
  team: "Team",
  owner: "Owner conversation",
  collaboration: "Agent collaboration",
  coding: "Coding with approval",
} as const;
type Choice = NativeReleaseView["choices"][number];
const kind = (c: Choice) => c.mode ?? "trial";
const group = (c: Choice) => c.setup ?? c.id;
const folder = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;

export function GrokModelPicker({
  releases,
  ready,
  disabled,
  setBusy,
  onChoose,
}: {
  releases: NativeReleaseView;
  ready: (choice: Choice) => boolean;
  disabled: boolean;
  setBusy: (busy: boolean) => void;
  onChoose: (id: string) => void;
}) {
  const { choices, startup, revision } = releases;
  const [mode, setMode] = useState("");
  const [setup, setSetup] = useState("");
  const [model, setModel] = useState("");
  const [catalog, setCatalog] = useState<{ setup: string; models: string[] }>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const allowed = choices.filter(ready);
  const permitted = (c: Choice) => !startup?.enabled || startup.target === c.id;
  const candidates = allowed.filter((c) => kind(c) === mode && permitted(c));
  const groups = [...new Map(candidates.map((c) => [group(c), c])).values()];
  const scope = candidates.filter((c) => group(c) === setup);
  const anchor = scope[0];
  const names = [...new Set([...scope.map((c) => c.model), ...(anchor?.mode && catalog?.setup === setup && !startup?.enabled ? catalog.models : [])])];
  const labels = names.map(modelName);
  const needsReview = anchor && model && !scope.some((c) => c.model === model);
  function chooseSetup(next: Choice[]) {
    const first = next[0];
    const unique = first && next.every((c) => group(c) === group(first));
    setSetup(unique ? group(first) : "");
    setModel(next.length === 1 ? first.model : "");
    onChoose(next.length === 1 ? first.id : "");
    setError("");
  }
  async function discover() {
    if (!anchor?.mode || loading || disabled || startup?.enabled) return;
    setBusy(true);
    setLoading(true);
    setError("");
    try {
      const { models } = await api.accountModels(revision, anchor.id);
      if (model && !scope.some((c) => c.model === model) && !models.includes(model)) setModel("");
      setCatalog({ setup, models });
    } catch (e) {
      setCatalog(undefined);
      if (!scope.some((c) => c.model === model)) setModel("");
      setError((e as Error).message);
    } finally {
      setLoading(false);
      setBusy(false);
    }
  }
  return (
    <>
      <div className="ui-form-row">
        <Select
          label="Session type"
          name="grok-mode"
          value={mode}
          disabled={disabled || loading}
          onChange={(e) => {
            const value = e.target.value;
            setMode(value);
            chooseSetup(allowed.filter((c) => kind(c) === value && permitted(c)));
          }}
        >
          <option value="">Choose a session type…</option>
          {[...new Set(allowed.map(kind))].map((value) => (
            <option key={value} value={value} disabled={!allowed.some((c) => kind(c) === value && permitted(c))}>
              {value === "trial" ? "Single trial" : nativeModes[value]}
            </option>
          ))}
        </Select>
        {groups.length > 1 && (
          <Select
            label="Account and workspace"
            name="grok-setup"
            value={setup}
            disabled={disabled || loading}
            onChange={(e) => chooseSetup(candidates.filter((c) => group(c) === e.target.value))}
          >
            <option value="">Choose a setup…</option>
            {groups.map((c, i) => (
              <option key={group(c)} value={group(c)}>
                {i + 1}. {c.tenant} · {folder(c.workspace).slice(0, 28)} · {c.account.slice(-6)}
              </option>
            ))}
          </Select>
        )}
        <Select
          label="Model"
          name="grok-model"
          value={anchor ? model : ""}
          disabled={!anchor || disabled || loading}
          onChange={(e) => {
            const value = e.target.value;
            setModel(value);
            onChoose(scope.find((c) => c.model === value)?.id ?? "");
          }}
        >
          <option value="">Choose a model…</option>
          {Object.entries(modelGroups).map(([key, group]) => {
            const groupNames = names.filter((id) => modelGroup(id) === key);
            return (
              groupNames.length > 0 && (
                <optgroup key={key} label={group.label}>
                  {groupNames.map((id) => (
                    <option key={id} value={id}>
                      {labels.indexOf(modelName(id)) === labels.lastIndexOf(modelName(id)) ? modelName(id) : id}
                    </option>
                  ))}
                </optgroup>
              )
            );
          })}
        </Select>
      </div>
      {anchor?.mode && releases.canListModels && !startup?.enabled && (
        <Actions>
          <Button variant="quiet" size="sm" disabled={disabled && !loading} busy={loading} subject={anchor.id} onClick={discover}>
            {catalog?.setup === setup ? "Refresh account models" : "Load account models"}
          </Button>
          <CardHelp>
            {catalog?.setup === setup ? "Only reviewed models can start a session." : "Showing reviewed models. Loading the account list sends no prompt."}
          </CardHelp>
        </Actions>
      )}
      {error && <FieldMessage tone="danger">{error}</FieldMessage>}
      {anchor && !scope.some((c) => c.model === model) && (
        <CardHelp>
          {anchor.tenant} · {folder(anchor.workspace)}
        </CardHelp>
      )}
      {needsReview && anchor.mode && (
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
