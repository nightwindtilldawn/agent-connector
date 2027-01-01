import { useEffect, useRef, useState, type Ref } from "react";
import type { LeaveGuard } from "./Settings.tsx";
import { Confirm, folderName } from "./settingsParts.tsx";
import { Button, EmptyState, FieldMessage, FolderIcon, Notice, RefreshButton, Select, SettingsGroup } from "./ui/index.ts";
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

  const active = loadError ? null : view?.active;
  return (
    <div className="ui-page knowledge-page ui-soft-actions" ref={setDialogHost}>
      <div className="manage-stack">
        <SettingsGroup id="knowledge-enrollment" title="Project enrollment" about="Enroll a registered project to manage its records and Shared Memory.">
          {loadError && (
            <div className="ui-row ui-row--stack">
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
                {loadError}
              </Notice>
            </div>
          )}
          {active && (
            <div className="ui-row">
              <FolderIcon className="ui-row-mark" />
              <div className="ui-row-text">
                <span className="ui-row-label">{folderName(active.root)}</span>
                <span className="ui-row-help">
                  <bdi>{active.root}</bdi>
                </span>
                {!active.available && (
                  <FieldMessage tone="warning">The original project is unavailable. Withdraw the enrollment to choose a project again.</FieldMessage>
                )}
              </div>
              <Confirm
                key={"withdraw-" + active.id}
                label="Withdraw enrollment"
                confirmLabel="Withdraw access"
                question={`Withdraw access to ${active.root}? Session grants end. Records and contributions stay stored until you delete them.`}
                danger
                disabled={busy}
                onConfirm={change}
              />
            </div>
          )}
          {active?.available && <MemoryEntry key={"viewer-" + active.id} changes={changes} enrollment={active.id} root={active.root} />}
          {!loadError &&
            view &&
            !view.active &&
            (view.projects.length ? (
              <div className="ui-row ui-row--stack">
                <div className="ui-form-row">
                  <Select label="Registered project" value={root} disabled={busy} onChange={(e) => setRoot(e.target.value)}>
                    <option value="">Choose a project</option>
                    {view.projects.map((p) => (
                      <option key={p}>{p}</option>
                    ))}
                  </Select>
                  <Button variant="primary" disabled={busy || !root} onClick={change}>
                    Enroll project
                  </Button>
                </div>
                <span className="ui-row-help">Enrollment alone gives no agent access.</span>
              </div>
            ) : (
              <EmptyState>Register a local project in Messaging settings to make it available here.</EmptyState>
            ))}
          {error && (
            <div className="ui-row ui-row--stack">
              <FieldMessage urgent>{error}</FieldMessage>
            </div>
          )}
        </SettingsGroup>
        {/* The editors stay mounted, with their drafts, while the enrollment can't be read. */}
        <div hidden={!!loadError}>
          <div className="manage-stack">
            {view?.active && (
              <>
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
            )}
            {!!view?.withdrawn.length && (
              <SettingsGroup id="knowledge-withdrawn" title="Withdrawn projects">
                {view.withdrawn.map((w) => (
                  <div key={w.id} className="ui-row">
                    <div className="ui-row-text">
                      <span className="ui-row-label">{w.label ?? "Earlier enrollment"}</span>
                      <span className="ui-row-help">
                        Withdrawn {new Date(w.withdrawnAt).toLocaleString()} · {w.id}
                      </span>
                    </div>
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
              </SettingsGroup>
            )}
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
        </div>
      </div>
    </div>
  );
}
