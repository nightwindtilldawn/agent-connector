// Guidelines on the planning board (docs/working-state-teams.md §8): the owner's advice to the agents working in a
// project, which they read with get_guidelines. Agent Connector enforces none of it. What it enforces is the project's
// Off, Ask or Allow setting, which the board shows apart from this.
//
// One read keeps the list current: every project that has guidelines, without their text. An editor loads its
// project's text only when it is opened. The engine decides every save: the page names the version the edit was
// started from, and a save against an older one is refused. What the editor holds at each step of a save is
// guidelines-view.ts, where it is tested; it is kept there for the page, since the Workbench shows a project's editor
// only while that project is open, and unsaved text must outlast that. Tested there too is what the list shows when it
// can't be read, and when the running engine is one from before guidelines: this page is served from disk, and can be
// newer than the engine it talks to.
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { GUIDELINES_MAX_CHARS, type GuidelinesProjectSummary, type GuidelinesView } from "../../src/api-types.ts";
import { api, timeAgo } from "./api.ts";
import {
  type EditorEvent,
  GuidelinesDrafts,
  type GuidelinesListState,
  guidelinesEditor,
  guidelinesPanel,
  heldAfter,
  holdsEditor,
  LIST_UNREAD,
  listAfter,
  SERVED_TIMES_NOTE,
  servedLine,
} from "./guidelines-view.ts";
import { watchQuery } from "./watchQuery.ts";

/** One for the page: the owner's unsaved texts, shared by the board's editors and the Workbench's. */
export const guidelineDrafts = new GuidelinesDrafts();

/** The last list read, and what is wrong with reading it now: an engine without guidelines, or a failure. */
export function useGuidelinesList(changes: EventTarget): GuidelinesListState {
  const [read, setRead] = useState<GuidelinesListState>(LIST_UNREAD);
  useEffect(
    () =>
      watchQuery(
        changes,
        // The answer is checked before it is shown (listAfter), whatever its type says here.
        (signal) => api.guidelinesList(signal),
        (answer) => setRead((state) => listAfter(state, { answer })),
        (cause) => setRead((state) => listAfter(state, { cause })),
      ),
    [changes],
  );
  return read;
}

/**
 * An editor for each of the board's projects, for each project that has guidelines though no task is left in it, and
 * for each project whose editor holds text the owner hasn't saved, until it is saved or discarded.
 */
export function BoardGuidelinesList({ projects, changes }: { projects: string[]; changes: EventTarget }) {
  const read = useGuidelinesList(changes);
  /** The projects whose editors hold unsaved text: they stay on the page whatever the board and the list say. */
  const [held, setHeld] = useState<ReadonlySet<string>>(() => new Set(guidelineDrafts.held()));
  const hold = useCallback((project: string, holds: boolean) => setHeld((h) => heldAfter(h, project, holds)), []);
  return <GuidelinesEditors read={read} projects={projects} held={held} hold={hold} />;
}

/** One project's editor, with the same notices as the board's list of them. */
export function ProjectGuidelines({ project, read }: { project: string; read: GuidelinesListState }) {
  return <GuidelinesEditors read={read} projects={[project]} only={project} />;
}

function GuidelinesEditors({
  read,
  projects,
  held,
  hold,
  only,
}: {
  read: GuidelinesListState;
  projects: string[];
  held?: ReadonlySet<string>;
  hold?: (project: string, holds: boolean) => void;
  /** Leaves out every other project that has guidelines. */
  only?: string;
}) {
  const panel = guidelinesPanel(read, projects, held);
  const shown = only === undefined ? panel.projects : panel.projects.filter((p) => p === only);
  if (!panel.unavailable && !panel.error && shown.length === 0) return null;
  return (
    <div className="board-guidelines-list">
      {/* An engine from before guidelines: one plain line, the same at every refresh, and the board is as it was. */}
      {panel.unavailable && <p className="board-meta muted">{panel.unavailable}</p>}
      {panel.error && (
        <p className="board-notice" role="status">
          {panel.error}
        </p>
      )}
      {shown.map((project) => (
        <BoardGuidelines key={project} project={project} summary={read.list?.projects.find((p) => p.project === project) ?? null} hold={hold} />
      ))}
    </div>
  );
}

function BoardGuidelines({
  project,
  summary,
  hold,
}: {
  project: string;
  summary: GuidelinesProjectSummary | null;
  /** Tells the list whether this editor holds unsaved text, so the list keeps it on the page while it does. */
  hold?: (project: string, holds: boolean) => void;
}) {
  const kept = () => guidelineDrafts.get(project);
  const state = useSyncExternalStore(guidelineDrafts.subscribe, kept, kept);
  // Text left unsaved is shown again as it was, rather than behind a closed line.
  const [open, setOpen] = useState(() => state.draft !== null);
  const [view, setView] = useState<GuidelinesView | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [retries, setRetries] = useState(0);

  // The text is read when the editor is opened, and again when the list says another version was saved.
  const listed = summary?.version ?? 0;
  // biome-ignore lint/correctness/useExhaustiveDependencies: `listed` and `retries` say when to read again
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    api.guidelines(project, controller.signal).then(
      (result) => {
        if (controller.signal.aborted) return;
        setView(result);
        setLoadFailed(false);
      },
      () => {
        if (!controller.signal.aborted) setLoadFailed(true);
      },
    );
    return () => controller.abort();
  }, [open, project, listed, retries]);

  const current = view?.current ?? null;
  const editor = guidelinesEditor(current, state);
  const step = (event: EditorEvent) => guidelineDrafts.step(project, event, current);
  // While the owner's text is unsaved, and until the list shows a version saved here, the list keeps this editor.
  const holds = holdsEditor(current, state, listed);
  useEffect(() => hold?.(project, holds), [hold, project, holds]);

  async function save() {
    // Asked of what is kept, not of what was drawn: a second click before the page redraws finds the save on its way.
    const { canSave, text, expectedVersion } = guidelinesEditor(current, kept());
    if (!canSave) return;
    step({ type: "save" });
    try {
      const { result } = await api.saveGuidelines(project, text, expectedVersion);
      const saved = { version: result.version, createdAt: result.createdAt, length: result.text.length };
      setView((v) => v && { ...v, current: result, versions: [saved, ...v.versions.filter((x) => x.version !== saved.version)] });
      step({ type: "saved", version: result.version });
    } catch (cause) {
      step({ type: "refused", message: cause instanceof Error ? cause.message : "" });
      // If it was refused because another version was saved, reading again shows that, and offers the latest.
      setRetries((n) => n + 1);
    }
  }

  const version = current?.version ?? listed;
  // The list is the fresher of the two for when a version was served.
  const served = summary && summary.version === current?.version ? summary : current;
  return (
    <details className="board-guidelines" open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>
        Guidelines for agents in <code>{project}</code>{" "}
        <span className="muted">
          · {version ? `version ${version}` : "none saved"} · advice, not enforced{editor.changed ? " · unsaved changes" : ""}
        </span>
      </summary>
      <p className="board-meta">
        Your advice to the agents working in this project, in your own words. They read it with <code>get_guidelines</code>. Agent Connector does not enforce
        it, and it permits nothing: what agents may do here is decided by the project’s Off, Ask or Allow setting and by your approvals.
      </p>
      {loadFailed && (
        <p className="board-notice" role="status">
          Couldn’t load this project’s guidelines{view ? ", so what is shown here may be out of date" : ""}. Check the engine connection.{" "}
          <button type="button" className="set-button" onClick={() => setRetries((n) => n + 1)}>
            Try again
          </button>
        </p>
      )}
      {!view && !loadFailed && <p className="board-meta muted">Loading…</p>}
      {view && (
        <>
          <div className="board-meta muted">
            {current && served ? (
              <>
                Version {current.version}, saved {timeAgo(current.createdAt)}. <span title={SERVED_TIMES_NOTE}>{servedLine(served, timeAgo)}</span>
              </>
            ) : (
              "No guidelines are saved for this project."
            )}
          </div>
          {current?.unreadable && (
            <p className="board-notice" role="status">
              Version {current.version} can’t be read: its record wasn’t written by this version of Agent Connector, or is damaged. Agents are given no
              guidelines for this project. A text saved here replaces it.
            </p>
          )}
          <textarea
            aria-label={`Guidelines for agents in ${project}`}
            value={editor.text}
            readOnly={editor.saving}
            aria-busy={editor.saving}
            onChange={(e) => step({ type: "typed", text: e.target.value })}
            placeholder="For example: how you want work reported, what to ask you about first, the conventions of this project."
          />
          <div className="board-actions">
            <button type="button" className="set-button" disabled={!editor.canSave} onClick={save}>
              {editor.saving ? "Saving…" : "Save"}
            </button>
            {state.draft && (
              <button type="button" className="set-button" disabled={editor.saving} onClick={() => step({ type: "discard" })}>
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
              These guidelines were saved again since you started editing, so this text can’t be saved over them. Copy what you want to keep, then load the
              latest.
            </p>
          )}
          {state.refused !== null && (
            <p className="board-notice" role="status">
              Not saved. {state.refused} Your text is still here.
            </p>
          )}
          {view.versions.length > 1 && (
            <details>
              <summary>Versions kept ({view.versions.length})</summary>
              <ul className="board-reported">
                {view.versions.map((v) => (
                  <li key={v.version}>
                    Version {v.version} · saved {timeAgo(v.createdAt)} · {v.length.toLocaleString()} characters
                    {v.unreadable && " · can’t be read"}
                    {v.version === current?.version && " · current"}
                  </li>
                ))}
              </ul>
            </details>
          )}
        </>
      )}
    </details>
  );
}
