// A project's guidelines on the planning board (docs/working-state-teams.md §8): the owner's advice to the agents
// working there, which they read with get_guidelines. Agent Connector enforces none of it. What it enforces is the
// project's Off, Ask or Allow setting, which the board shows apart from this. The engine decides every save: the page
// names the version the edit was started from, and a save against an older one is refused.
import { useEffect, useState } from "react";
import { GUIDELINES_MAX_CHARS, type GuidelinesView } from "../../src/api-types.ts";
import { api, timeAgo } from "./api.ts";
import { type GuidelinesDraft, guidelinesEditor, servedLine } from "./guidelines-view.ts";
import { watchQuery } from "./watchQuery.ts";

export function BoardGuidelines({ project, changes }: { project: string; changes: EventTarget }) {
  const [view, setView] = useState<GuidelinesView | null>(null);
  const [draft, setDraft] = useState<GuidelinesDraft | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => watchQuery(changes, (signal) => api.guidelines(project, signal), setView), [changes, project]);

  // An engine from before guidelines has no such route: the board then shows nothing here.
  if (!view) return null;
  const current = view.current;
  const editor = guidelinesEditor(current, draft);

  async function save() {
    setNotice(null);
    setSaving(true);
    try {
      const { result } = await api.saveGuidelines(project, editor.text, editor.expectedVersion);
      const saved = { version: result.version, createdAt: result.createdAt, length: result.text.length };
      setView((v) => v && { ...v, current: result, versions: [saved, ...v.versions.filter((x) => x.version !== saved.version)] });
      setDraft(null);
    } catch (cause) {
      setNotice(`Not saved. ${cause instanceof Error ? cause.message : ""}`);
    } finally {
      setSaving(false);
    }
  }

  function discard() {
    setDraft(null);
    setNotice(null);
  }

  return (
    <details className="board-guidelines">
      <summary>
        Guidelines for agents in <code>{project}</code>{" "}
        <span className="muted">
          · {current ? `version ${current.version}` : "none saved"} · advice, not enforced{editor.changed ? " · unsaved changes" : ""}
        </span>
      </summary>
      <p className="board-meta">
        Your advice to the agents working in this project, in your own words. They read it with <code>get_guidelines</code>. Agent Connector does not enforce
        it, and it permits nothing: what agents may do here is decided by the project’s Off, Ask or Allow setting and by your approvals.
      </p>
      <div className="board-meta muted">
        {current
          ? `Version ${current.version}, saved ${timeAgo(current.createdAt)}. ${servedLine(current, timeAgo)}`
          : "No guidelines are saved for this project."}
      </div>
      <textarea
        aria-label={`Guidelines for agents in ${project}`}
        value={editor.text}
        onChange={(e) => setDraft({ text: e.target.value, base: editor.expectedVersion })}
        placeholder="For example: how you want work reported, what to ask you about first, the conventions of this project."
      />
      <div className="board-actions">
        <button type="button" className="set-button" disabled={!editor.canSave || saving} onClick={save}>
          Save
        </button>
        {draft && (
          <button type="button" className="set-button" disabled={saving} onClick={discard}>
            {editor.stale ? "Discard my text and load the latest" : "Discard changes"}
          </button>
        )}
        <span className={editor.over ? "board-guidelines-over" : "muted"}>
          {editor.count.toLocaleString()} of {GUIDELINES_MAX_CHARS.toLocaleString()} characters
          {editor.over > 0 && `: ${editor.over.toLocaleString()} too many`}
        </span>
      </div>
      {editor.changed && editor.text === "" && <p className="board-notice">Saving an empty text tells agents you give no guidance now.</p>}
      {editor.stale && (
        <p className="board-notice" role="status">
          These guidelines were saved again since you started editing, so this text can’t be saved over them. Copy what you want to keep, then load the latest.
        </p>
      )}
      {notice && (
        <p className="board-notice" role="status">
          {notice}
        </p>
      )}
      {view.versions.length > 1 && (
        <details>
          <summary>Versions kept ({view.versions.length})</summary>
          <ul className="board-reported">
            {view.versions.map((v) => (
              <li key={v.version}>
                Version {v.version} · saved {timeAgo(v.createdAt)} · {v.length.toLocaleString()} characters
                {v.version === current?.version && " · current"}
              </li>
            ))}
          </ul>
        </details>
      )}
    </details>
  );
}
