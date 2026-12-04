import { useEffect, useState } from "react";
import { api } from "./api.ts";
import { watchQuery } from "./watchQuery.ts";
import { OwnerRecords } from "./OwnerRecords.tsx";
import type { EnrollmentView } from "../../src/api-types.ts";

export function KnowledgeSettings({ changes }: { changes: EventTarget }) {
  const [view, setView] = useState<EnrollmentView | null>(null);
  const [root, setRoot] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [version, setVersion] = useState(0);
  useEffect(() => {
    return watchQuery(
      changes,
      () => api.knowledgeEnrollment(),
      setView,
      () => {
        setView(null);
        setError("Project enrollment could not be loaded.");
      },
    );
  }, [changes, version]);

  async function change() {
    if (!view || busy) return;
    if (view.active && !window.confirm("Withdraw project access? Saved revisions become unavailable until deleted.")) return;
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
    if (busy || !window.confirm("Permanently delete every submission and correction in this withdrawn enrollment?")) return;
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
      <p>Select the local project for workbench curation. Agent access requires separate qualification.</p>
      {view?.active ? (
        <>
          <p>
            <strong>Enrolled project</strong>
            <br />
            {view.active.root}
          </p>
          {!view.active.available && <p role="status">The original project is unavailable. Withdraw the enrollment to choose a project again.</p>}
          <button type="button" disabled={busy} onClick={change}>
            Withdraw enrollment
          </button>
          {view.active.available && <OwnerRecords changes={changes} key={view.active.id} enrollment={view.active.id} />}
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
        <p key={w.id}>
          Withdrawn {new Date(w.withdrawnAt).toLocaleString()} · {w.id.slice(0, 8)}{" "}
          <button type="button" disabled={busy} onClick={() => erase(w.id)}>
            Delete retained revisions
          </button>
        </p>
      ))}
      {error && (
        <p role="alert">
          {error}{" "}
          <button type="button" disabled={busy} onClick={() => setVersion((v) => v + 1)}>
            Refresh
          </button>
        </p>
      )}
    </section>
  );
}
