import type { WorkstreamImportEntry, WorkstreamImportGroup, WorkstreamImportReason } from "../../src/api-types.ts";
import { type GroupingProblem, GROUPING_LIMITS, groupKey } from "../../src/browser-grouping.ts";
import { confirmable, decisionOn, entryKey, type GroupingState, type Organization, outdated } from "./organization.ts";

/** Why an entry isn't placed as this browser has it, or what it would be placed over. */
const ENTRY: Partial<Record<WorkstreamImportReason, string>> = {
  owner: "You left it out",
  group: "Left out with its workstream",
  "engine-choice": "You placed it in the shared grouping",
  "engine-cleared": "You cleared its placement in the shared grouping",
  "engine-match": "Its verified checkout places it",
  "left-project": "It was in another project since, so this may be an old placement",
  "unknown-task": "This task doesn't exist any more",
  "replaced-task": "Another task has this ID now",
  "project-changed": "The task is in another project now",
  "subordinate-session": "It works for another session and is shown with it",
  "unknown-session": "The engine doesn't know this session",
};
const PROBLEM: Record<GroupingProblem["reason"], string> = {
  key: "its key isn't exact",
  label: "its workstream or milestone isn't one short line",
  target: "its workstream can't be read",
  malformed: "it isn't in the expected form",
  repeated: "it is written more than once",
};
export const counted = (n: number, noun: string) => n + " " + noun + (n === 1 ? "" : "s");

/** The import of this browser's grouping, in the Workbench's own dialog: what it would do, the owner's choices, and what was recorded. */
export function ImportGrouping({
  org,
  state,
  nameOf,
  projectOf,
}: {
  org: Organization;
  state: GroupingState;
  nameOf: (entry: WorkstreamImportEntry) => string;
  projectOf: (id: string) => string;
}) {
  const { draft, snapshot } = state;
  if (!draft) return <p>No import is open.</p>;
  const { view, step } = draft;
  const done = step === "done";
  const fixed = step !== "ready" && step !== "changed";
  const stale = outdated(state);
  const streams = snapshot?.workstreams ?? [];
  const named = (id: string | null) => {
    const w = streams.find((x) => x.id === id);
    return w ? "“" + w.name + "”" + (w.state === "archived" ? " (archived)" : "") : "a workstream that isn't listed";
  };

  /** Where the engine has an entry now. */
  function engineHas(e: WorkstreamImportEntry) {
    if (e.kind === "task") return e.preview?.engine?.workstream ? named(e.preview.engine.workstream) + " · " + (e.preview.engine.milestone || "Tasks") : "";
    const at = e.preview?.engine;
    return !at ? "" : at.kind === "workstream" ? named(at.workstream) : at.kind === "general" ? projectOf(at.project) + " · General" : "Unassigned";
  }
  function outcome(e: WorkstreamImportEntry) {
    const why = e.reason ? (ENTRY[e.reason] ?? "") : "";
    const now = engineHas(e);
    if (e.outcome === "same") return "Already there";
    if (e.outcome === "placed")
      return (done ? "Placed" : "Will be placed") + (why ? ", replacing the shared placement" + (now ? " in " + now : "") + " · " + why : "");
    if (e.outcome === "kept") return "Kept as the shared grouping has it" + (now ? ": " + now : "") + " · " + why;
    return (e.outcome === "unavailable" ? "Can't be placed" : "Not imported") + " · " + why;
  }
  function row(e: WorkstreamImportEntry) {
    const conflict = e.outcome === "kept" || (e.outcome === "placed" && e.reason !== null);
    const choosable = !done && (conflict || e.outcome === "placed" || e.reason === "owner");
    const use = decisionOn(draft!.decisions, e);
    const id = e.kind === "task" ? e.id : e.session;
    return (
      <li key={entryKey(e)} data-entry={id} data-outcome={e.outcome}>
        <span>
          {nameOf(e)}
          <small>
            {id}
            {e.kind === "task" && " · Milestone " + (e.milestone || "Tasks")} · {outcome(e)}
          </small>
        </span>
        {choosable && (
          <label>
            <input
              type="checkbox"
              disabled={fixed}
              checked={conflict ? use === "replace" : use !== "keep"}
              onChange={(event) => org.decideEntry(e, conflict ? (event.target.checked ? "replace" : null) : event.target.checked ? null : "keep")}
            />
            {conflict ? "Replace" : "Import"}
          </label>
        )}
      </li>
    );
  }

  function becomes(g: WorkstreamImportGroup) {
    if (g.outcome === "created") return done ? "Made as " + named(g.workstream) : "Makes a new workstream, “" + (g.preview?.as ?? g.name) + "”";
    if (g.outcome === "used") return (done ? "Went to " : "Goes to ") + named(g.workstream);
    const held = g.preview?.existing ? named(g.preview.existing) : "one of this name";
    switch (g.reason) {
      case "owner":
        return "You left it out";
      case "same-name":
        return done
          ? "Not imported: a workstream has this name"
          : "Not imported yet: " + held + " exists and may be another one. Choose it, a new name, or leave this out";
      case "archived":
        return "Not imported: " + (done ? "its workstream is archived" : held + " stays archived. Choose another workstream or a new name");
      case "unknown-project":
        return "Not imported: the engine doesn't know its project now";
      case "limit":
        return "Not imported: its project has no room for another workstream";
      default:
        return "Nothing in it can be placed, so no workstream is made";
    }
  }
  function choice(g: WorkstreamImportGroup) {
    const decision = draft!.decisions.groups?.find((d) => groupKey({ project: d.project ?? "", name: d.name }) === groupKey(g));
    const status = g.preview?.status;
    const byDefault =
      status === "new" ? "New workstream “" + g.name + "”" : status === "mapped" ? named(g.preview!.existing) + " · imported there before" : "Keep it out";
    return (
      <>
        <select
          aria-label={"Where “" + g.name + "” goes"}
          disabled={fixed}
          value={!decision ? "" : decision.use === "workstream" ? decision.workstream : decision.use}
          onChange={(event) => {
            const to = event.target.value;
            const as = g.name.slice(0, GROUPING_LIMITS.label - 15).trim() + " (this browser)";
            org.decideGroup(g, !to ? null : to === "skip" ? { use: "skip" } : to === "create" ? { use: "create", as } : { use: "workstream", workstream: to });
          }}
        >
          <option value="">{byDefault}</option>
          {streams
            .filter((w) => w.project === g.project && (w.state === "active" || (decision?.use === "workstream" && decision.workstream === w.id)))
            .map((w) => (
              <option key={w.id} value={w.id}>
                Existing {named(w.id)}
              </option>
            ))}
          {status !== "unavailable" && <option value="create">New workstream with another name…</option>}
          <option value="skip">Leave it out</option>
        </select>
        {decision?.use === "create" && (
          <input
            aria-label={"New name for “" + g.name + "”"}
            disabled={fixed}
            maxLength={GROUPING_LIMITS.label}
            value={decision.as}
            onChange={(event) => org.decideGroup(g, { use: "create", as: event.target.value })}
          />
        )}
      </>
    );
  }

  function summary() {
    if (!view) return null;
    const of = (...outcomes: string[]) => view.entries.filter((e) => outcomes.includes(e.outcome));
    const placed = of("placed");
    const out = of("skipped", "unavailable").length + view.problems.length;
    return [
      counted(view.groups.filter((g) => g.outcome === "created").length, "new workstream"),
      counted(placed.filter((e) => e.kind === "task").length, "task") +
        " and " +
        counted(placed.filter((e) => e.kind === "session").length, "session") +
        " placed",
      of("same").length + " already there",
      of("kept").length + " kept as shared",
      out + " not imported",
    ].join(" · ");
  }
  const loose = view?.entries.filter((e) => !e.group) ?? [];
  const status =
    step === "reading"
      ? "Comparing with the shared grouping…"
      : step === "applying"
        ? "Importing…"
        : step === "unknown"
          ? "The engine didn't answer, so the import may or may not be recorded. Checking sends exactly the same request: it is never applied twice."
          : done
            ? "Recorded " + (view?.at ? new Date(view.at).toLocaleString() : "") + ". The Workbench now shows the shared grouping."
            : (stale ?? (step === "changed" && view ? "Update the preview to see what your choices do. Nothing is imported until then." : null));
  return (
    <div className="importGrouping" data-step={step}>
      <p>
        The preview sends this browser's grouping to your engine to compare it. Nothing changes until you import, only navigation changes then, and this
        browser's copy is kept.
      </p>
      {draft.message && (
        <p className="notice" role="alert">
          {draft.message}
        </p>
      )}
      {status && status !== draft.message && <p role="status">{status}</p>}
      {view && (
        <p>
          <b>{summary()}</b>
        </p>
      )}
      {view?.groups.map((g) => (
        <section key={groupKey(g)} data-group={g.name} data-outcome={g.outcome}>
          <h3>
            {projectOf(g.project)} / {g.name}
          </h3>
          <small>
            {becomes(g)}
            {g.preview?.sameName && ". Another workstream has this name now"}
          </small>
          {!done && choice(g)}
          <ul>{view.entries.filter((e) => e.group && groupKey(e.group) === groupKey(g)).map(row)}</ul>
        </section>
      ))}
      {!!loose.length && (
        <section>
          <h3>Unassigned</h3>
          <small>Sessions you placed in Unassigned in this browser</small>
          <ul>{loose.map(row)}</ul>
        </section>
      )}
      {!!view?.problems.length && (
        <section data-problems>
          <h3>Can't be read · {view.problems.length}</h3>
          <small>These stay in this browser as they are and aren't imported.</small>
          <ul>
            {view.problems.map((p) => (
              <li key={p.kind + p.key}>
                <span>
                  {p.kind === "field" ? "Section" : p.kind === "task" ? "Task" : "Session"} <code>{p.key}</code>
                  <small>Left out: {PROBLEM[p.reason]}</small>
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}
      {!done && (
        <div className="actions">
          {step === "unknown" ? (
            <button type="button" className="wb-btn primary" onClick={() => void org.retry()}>
              Check the result
            </button>
          ) : (
            <>
              <button type="button" className="wb-btn outline" disabled={fixed} onClick={() => void org.preview()}>
                Update preview
              </button>
              <button type="button" className="wb-btn primary" disabled={!confirmable(state)} onClick={() => void org.apply()}>
                Import
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}
