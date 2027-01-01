import { useEffect, useRef, useState, type Ref } from "react";
import type { LeaveGuard } from "./Settings.tsx";
import { Confirm } from "./settingsParts.tsx";
import { RefreshButton, Button, Notice, SettingsGroup } from "./ui/index.ts";
import { api, isTransientReadError } from "./api.ts";
import { watchQuery } from "./watchQuery.ts";
import { OwnerRecords } from "./OwnerRecords.tsx";
import { TaskLeaveGuard } from "./KnowledgeLeave.tsx";
import { EvidenceSearch } from "./EvidenceSearch.tsx";
import { ClaudeTaskSettings } from "./ClaudeTaskSettings.tsx";
import { AgentObservations } from "./AgentObservations.tsx";
import { SessionMemory } from "./SessionMemory.tsx";
import { MemoryEntry } from "./MemoryViewer.tsx";
import type { EnrollmentView } from "../../src/api-types.ts";

export function KnowledgeSettings({ changes, guard }: { changes: EventTarget; guard: Ref<LeaveGuard> }) {
  // The editor stays mounted but hidden during a read outage. Its confirmation must stay visible.
  const [dialogHost, setDialogHost] = useState<HTMLDivElement | null>(null);
  // Only the dirty bit crosses editors. The prompt and one-task permissions stay local.
  const taskDraft = useRef(false);
  const [view, setView] = useState<EnrollmentView | null>(null);
  const [root, setRoot] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [loadError, setLoadError] = useState("");
  const [retrying, retry] = useState(false);
  const [version, setVersion] = useState(0);
  const [intake, setIntake] = useState<{ id: string; name: string; enrollment: string }>();
  // biome-ignore lint/correctness/useExhaustiveDependencies: version isn't read here; a new one is the cue to read again
  useEffect(() => {
    return watchQuery(
      changes,
      () => api.knowledgeEnrollment(),
      (v) => {
        retry(false);
        setView(v);
        setLoadError("");
      },
      (failure) => {
        retry(false);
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
    <div className="ui-page knowledge-page" ref={setDialogHost}>
      <SettingsGroup
        id="knowledge-enrollment"
        title="Project enrollment"
        help="Enroll a registered project to manage its records and Shared Memory. Enrollment alone gives no agent access."
      >
        <div hidden={!!loadError}>
          {view?.active ? (
            <>
              <div className="ui-row">
                <div className="ui-row-text">
                  <span className="ui-row-label">Enrolled project</span>
                  <span className="ui-row-help">
                    <bdi>{view.active.root}</bdi>
                  </span>
                </div>
              </div>
              {view.active.available && !loadError && (
                <MemoryEntry key={"viewer-" + view.active.id} changes={changes} enrollment={view.active.id} root={view.active.root} />
              )}
              {!view.active.available && (
                <Notice tone="warning">The original project is unavailable. Withdraw the enrollment to choose a project again.</Notice>
              )}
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
              {!view.active.available && <TaskLeaveGuard guard={guard} taskDraft={taskDraft} dialogHost={dialogHost} />}
              {view.active.available && (
                <OwnerRecords
                  dialogHost={dialogHost}
                  guard={guard}
                  taskDraft={taskDraft}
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
              <div className="ui-form-row knowledge-enroll">
                <label className="ui-field">
                  <span className="ui-field-label">Registered project</span>
                  <select className="ui-input" value={root} disabled={busy} onChange={(e) => setRoot(e.target.value)}>
                    <option value="">Choose a project</option>
                    {view.projects.map((p) => (
                      <option key={p}>{p}</option>
                    ))}
                  </select>
                </label>
                <Button variant="primary" disabled={busy || !root} onClick={change}>
                  Enroll project
                </Button>
              </div>
            ) : (
              <p className="ui-empty">Register a local project in Messaging settings to make it available here.</p>
            ))
          )}
          {view?.withdrawn.map((w) => (
            <div key={w.id} className="ui-row ui-row--stack">
              <span className="ui-row-help">
                {w.label ?? "Earlier enrollment"} · Withdrawn {new Date(w.withdrawnAt).toLocaleString()} · {w.id}
              </span>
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
              draft={taskDraft}
              changes={changes}
              enrollment={view.active?.available ? view.active.id : null}
              setIntake={setIntake}
            />
          )}
        </div>
        {(loadError || error) && (
          <Notice
            tone="danger"
            actions={
              <RefreshButton
                label="Refresh project enrollment"
                disabled={busy}
                busy={retrying}
                onClick={() => {
                  retry(true);
                  setVersion((v) => v + 1);
                }}
              />
            }
          >
            {loadError || error}
          </Notice>
        )}
      </SettingsGroup>
    </div>
  );
}
