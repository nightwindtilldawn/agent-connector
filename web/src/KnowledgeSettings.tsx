import { useEffect, useState } from "react";
import { Confirm } from "./settingsParts.tsx";
import { api, isTransientReadError } from "./api.ts";
import { watchQuery } from "./watchQuery.ts";
import { OwnerRecords } from "./OwnerRecords.tsx";
import { EvidenceSearch } from "./EvidenceSearch.tsx";
import { ClaudeTaskSettings } from "./ClaudeTaskSettings.tsx";
import { AgentObservations } from "./AgentObservations.tsx";
import { SessionMemory } from "./SessionMemory.tsx";
import type { EnrollmentView } from "../../src/api-types.ts";

export function KnowledgeSettings({ changes }: { changes: EventTarget }) {
  const [view, setView] = useState<EnrollmentView | null>(null);
  const [root, setRoot] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [loadError, setLoadError] = useState("");
  const [version, setVersion] = useState(0);
  const [intake, setIntake] = useState<{ id: string; name: string; enrollment: string }>();
  useEffect(() => {
    return watchQuery(
      changes,
      () => api.knowledgeEnrollment(),
      (v) => {
        setView(v);
        setLoadError("");
      },
      (failure) => {
        if (!isTransientReadError(failure)) setView(null);
        setLoadError("Project enrollment could not be loaded.");
      },
    );
  }, [changes, version]);

  async function change() {
    if (!view || busy) return;
    setBusy(true);
    setError("");
    try {
      const updated = view.active
        ? await api.changeKnowledgeEnrollment("withdraw", view.active.id)
        : await api.changeKnowledgeEnrollment("enroll", crypto.randomUUID(), root);
      setView(updated);
      setRoot("");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function erase(id: string) {
    if (busy) return;
    setBusy(true);
    try {
      setView(await api.changeKnowledgeEnrollment("erase", id));
      setError("");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section>
      <h4>Project enrollment</h4>
      <p>Enroll a registered project to manage its records and Shared Memory. Enrollment alone gives no agent access.</p>
      <div hidden={!!loadError}>
        {view?.active ? (
          <>
            <p>
              <strong>Enrolled project</strong>
              <br />
              {view.active.root}
            </p>
            {!view.active.available && <p role="status">The original project is unavailable. Withdraw the enrollment to choose a project again.</p>}
            <Confirm
              key={"withdraw-" + view.active.id}
              label="Withdraw enrollment"
              confirmLabel="Withdraw access"
              question={`Withdraw access to ${view.active.root}? Session grants end. Records and contributions stay stored until you delete them.`}
              disabled={busy}
              onConfirm={change}
            />
            {!loadError && (
              <SessionMemory
                key={view.active.id + (view.active.available ? "-online" : "-unavailable")}
                changes={changes}
                enrollment={view.active.id}
                root={view.active.root}
                available={view.active.available}
              />
            )}
            {view.active.available && (
              <OwnerRecords
                changes={changes}
                key={view.active.id}
                enrollment={view.active.id}
                intake={intake?.enrollment === view.active.id ? intake : undefined}
              />
            )}
            {view.active.available && <EvidenceSearch key={"search-" + view.active.id} changes={changes} enrollment={view.active.id} />}
            {view.active.available && <AgentObservations key={"observations-" + view.active.id} changes={changes} enrollment={view.active.id} />}
          </>
        ) : (
          view &&
          (view.projects.length ? (
            <>
              <label>
                Registered project{" "}
                <select value={root} disabled={busy} onChange={(e) => setRoot(e.target.value)}>
                  <option value="">Choose a project</option>
                  {view.projects.map((p) => (
                    <option key={p}>{p}</option>
                  ))}
                </select>
              </label>{" "}
              <button type="button" disabled={busy || !root} onClick={change}>
                Enroll project
              </button>
            </>
          ) : (
            <p>Register a local project in Messaging settings to make it available here.</p>
          ))
        )}
        {view?.withdrawn.map((w) => (
          <div key={w.id}>
            <p>
              {w.label ?? "Earlier enrollment"} · Withdrawn {new Date(w.withdrawnAt).toLocaleString()} · {w.id}
            </p>
            <Confirm
              label="Delete retained revisions"
              confirmLabel="Delete retained text"
              question={`Delete retained record and contribution text, reasons and digests for ${w.label ?? w.id}? Revision IDs, links and timestamps remain.`}
              disabled={busy}
              danger
              onConfirm={() => erase(w.id)}
            />
          </div>
        ))}
        {view && (
          <ClaudeTaskSettings
            key={view.active?.id ?? "no-project"}
            changes={changes}
            enrollment={view.active?.available ? view.active.id : null}
            setIntake={setIntake}
          />
        )}
      </div>
      {(loadError || error) && (
        <p role="alert">
          {loadError || error}{" "}
          <button type="button" disabled={busy} onClick={() => setVersion((v) => v + 1)}>
            Refresh
          </button>
        </p>
      )}
    </section>
  );
}
