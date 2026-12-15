import { useState } from "react";
import type {
  InitiativeSettings,
  InitiativePerson,
  InitiativeMode,
  InitiativeSettingRequest,
  InitiativeSettingResult,
  WorkstreamsSnapshot,
} from "../../src/api-types.ts";
import { api } from "./api.ts";
const modeName: Record<InitiativeSettings["mode"], string> = {
  autonomous: "Autonomous (unavailable)",
  off: "Off",
  suggest: "Suggest",
  "auto-join": "Auto-join",
};
const effect: Record<InitiativeMode, string> = {
  off: "Retire existing session associations, block automatic reassociation and keep their history.",
  suggest: "Let eligible sessions request an association. Only you can approve it.",
  "auto-join": "Let eligible sessions join a single exact published match. New workstreams still require your decision.",
};
const person = (p: InitiativePerson) => p.session + " · " + p.integration + " · " + p.provider;
const identity = (p: InitiativePerson) => JSON.stringify([p.session, p.integration, p.provider]);
type Preview = Exclude<InitiativeSettingResult, { saved: true }>;
export function InitiativeSettingsPanel({
  project,
  expected,
  streams,
  refresh,
}: {
  project: InitiativeSettings;
  expected: number;
  streams: WorkstreamsSnapshot["workstreams"];
  refresh: () => void;
}) {
  const [pending, busy] = useState(false);
  const [selected, pick] = useState<string[]>([]);
  const [id, setStream] = useState("");
  const [preview, show] = useState<Preview | null>(null);
  const [warning, warn] = useState("");
  const active = streams.filter((w) => w.project === project.project && w.state === "active");
  const chosen = active.find((w) => w.id === id);
  const shared = project.shared.find((w) => w.stream === id);
  const matching = project.recipients.filter((p) => selected.includes(identity(p)));
  const change = preview?.revision === expected ? preview.change : null;
  async function run(request: InitiativeSettingRequest) {
    if (pending) return;
    busy(true);
    warn("");
    show(null);
    try {
      const result = await api.initiativeSettings(request);
      if ("saved" in result) {
        pick([]);
        setStream("");
        refresh();
      } else show(result);
    } catch {
      warn("Settings could not be verified. Review the current scope again.");
      refresh();
    } finally {
      busy(false);
    }
  }
  return (
    <details className="orgForm">
      <summary>
        Initiative organization · {modeName[project.mode]}
        {project.pending > 0 && " · " + project.pending + " pending"}
      </summary>
      <small>{project.pending} pending for this project. Only verified sessions can participate. No task, messaging or execution permissions change.</small>
      <div>
        {project.allowed
          .filter((m) => m !== project.mode)
          .map((mode) => (
            <button
              key={mode}
              type="button"
              className="wb-btn outline"
              disabled={pending}
              onClick={() => run({ action: "policy", project: project.project, mode, expected })}
            >
              Preview {modeName[mode]}
            </button>
          ))}
      </div>
      {project.mode !== "off" && project.mode !== "autonomous" && active.length > 0 && (
        <details>
          <summary>Published workstream names · {project.shared.length}</summary>
          <label>
            Workstream
            <select
              disabled={pending}
              value={id}
              onChange={(e) => {
                setStream(e.target.value);
                pick([]);
                show(null);
              }}
            >
              <option value="">Select an active workstream</option>
              {active.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name} · {s.id}
                </option>
              ))}
            </select>
          </label>
          {chosen && (
            <>
              <p>Current audience</p>
              {shared ? shared.audience.map((p) => <p key={identity(p)}>{person(p)}</p>) : <small>Private</small>}
              <p>Choose the complete replacement audience. Only the exact name is shared.</p>
              {project.recipients.map((p) => (
                <label key={identity(p)}>
                  <input
                    type="checkbox"
                    disabled={pending}
                    checked={selected.includes(identity(p))}
                    onChange={(e) => {
                      show(null);
                      pick(e.target.checked ? [...selected, identity(p)] : selected.filter((k) => k !== identity(p)));
                    }}
                  />
                  {person(p)}
                </label>
              ))}
              <button
                className="wb-btn outline"
                type="button"
                disabled={pending || (!matching.length && !shared) || matching.length > 100}
                onClick={() => run({ action: "publish", expected, project: project.project, stream: chosen.id, name: chosen.name, audience: matching })}
              >
                {matching.length ? "Preview publication" : "Preview withdrawal"}
              </button>
            </>
          )}
        </details>
      )}
      {warning && <p role="status">{warning}</p>}
      {preview && change && (
        <>
          <h4>Confirm organization change</h4>
          <p>
            {preview.prior.project} · generation {preview.prior.generation}
          </p>
          {change.action === "policy" ? (
            <>
              <strong>
                {modeName[preview.prior.mode]} → {modeName[change.mode]}
              </strong>
              <p>{effect[change.mode]}</p>
              <p>
                Withdraw {preview.prior.pending} pending proposals and {preview.prior.shared.length} publications. If the original grant expires or the engine
                restarts, affected sessions stop participating.
              </p>
            </>
          ) : (
            <>
              <p>
                {change.name} · {change.stream}
              </p>
              <p>{change.audience.length ? "Replace the audience with these sessions" : "Withdraw this publication"}</p>
              {change.audience.map((p) => (
                <p key={identity(p)}>{person(p)}</p>
              ))}
            </>
          )}
          <button type="button" className="wb-btn primary" disabled={pending} onClick={() => run({ action: "save", token: preview.token })}>
            Confirm change
          </button>
          <button type="button" className="wb-btn outline" disabled={pending} onClick={() => show(null)}>
            Cancel
          </button>
        </>
      )}
    </details>
  );
}
