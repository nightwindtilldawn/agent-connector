import { useRef, useState } from "react";
import type { GroupDraft, WorkstreamsSnapshot } from "../../src/api-types.ts";
import type { Organization } from "./organization.ts";
import type { workspace } from "./workspace.ts";

export const SUGGEST = "Suggest grouping";
export function GroupingPreview({
  project,
  view,
  org,
  snapshot,
  busy,
}: {
  project: string;
  view: ReturnType<typeof workspace>;
  org: Organization;
  snapshot: WorkstreamsSnapshot;
  busy: boolean;
}) {
  const [draft, setDraft] = useState<GroupDraft>();
  const [error, fail] = useState("");
  const [revision, readAt] = useState(-1);
  const [archived, include] = useState(false);
  const [names, rename] = useState<Record<string, string>>({});
  const [selected, select] = useState<string[]>([]);
  const [choices, choose] = useState<Record<string, string>>({});
  const sequence = useRef(0);
  const visible = view.sessions
    .filter((s) => archived || !view.archiveOwner.has(s.key))
    .map((s) => s.key)
    .sort();
  const visibility = JSON.stringify([visible, archived, [...view.archiveOwner.keys()].sort()]);
  const [scope, record] = useState("");
  const stale = revision !== snapshot.revision || visibility !== scope;
  const hidden = (s: string) => view.archiveOwner.has(s);
  const available = (s: string) => !!view.personFor(s) && !view.tree.parentOf.has(s) && (archived || !hidden(s));
  const rows = draft?.rows.filter((r) => available(r.session)) ?? [];
  const streams = snapshot.workstreams.filter((w) => w.project === project && w.state === "active");
  const options = [
    ...streams.map((w) => ({ id: w.id, name: w.name })),
    ...(draft?.groups ?? []).filter((g) => selected.includes(g.ref)).map((g) => ({ id: g.ref, name: names[g.ref] })),
  ];
  const name = (key: string) => options.find((w) => w.id === key)?.name ?? names[key] ?? "Unavailable";
  const creates = selected.map((ref) => ({ ref, name: names[ref].trim() }));
  const pins = rows.flatMap((r) => (options.some((w) => w.id === choices[r.session]) ? [{ session: r.session, target: choices[r.session] }] : []));
  const conflict = creates.some(
    (c) =>
      !c.name || snapshot.workstreams.some((w) => w.project === project && w.name === c.name) || creates.filter((other) => c.name === other.name).length !== 1,
  );
  const clear = () => {
    choose({});
    select([]);
    fail("");
  };
  async function refresh() {
    const request = ++sequence.current;
    clear();
    setDraft(undefined);
    try {
      const { draft } = await org.change({ action: "suggest", project, visible, preview: true }, snapshot.revision);
      if (request !== sequence.current) return;
      record(visibility);
      if (!draft || draft.project !== project) throw Error("This engine does not support grouping suggestions.");
      rename(Object.fromEntries(draft.groups.map((g) => [g.ref, g.name])));
      readAt(snapshot.revision);
      setDraft(draft);
    } catch (e) {
      if (request === sequence.current) fail(String(e));
    }
  }
  return (
    <div className="orgForm">
      <p>Uses task relationships in this project on this device. No conversations or provider calls. Placements are shared. Tasks stay put.</p>
      <label>
        <input
          type="checkbox"
          checked={archived}
          disabled={busy}
          onChange={(e) => {
            include(e.target.checked);
            clear();
            setDraft(undefined);
          }}
        />{" "}
        Include archived branches in this preview · archive settings stay unchanged
      </label>
      {error && <p role="alert">{error}</p>}
      <button type="button" className="wb-btn outline" disabled={busy} onClick={() => void refresh()}>
        {draft ? "Refresh suggestions" : "Find suggestions"}
      </button>
      {draft && (
        <>
          {stale && <p role="alert">The organization changed. Refresh before continuing.</p>}
          <fieldset disabled={busy || stale} className="suggestions">
            <p>
              {rows.length} top sessions shown · {draft.protected} protected or unverifiable · {draft.rows.length - rows.length} hidden or unavailable
            </p>
            {!!draft.overflow && <p>{draft.overflow} more sessions exceed the preview limit.</p>}
            {draft.groups.length > 0 && (
              <>
                <h3>Proposed workstreams</h3>
                {draft.groups.map((g) => (
                  <div key={g.ref}>
                    <label>
                      <input
                        type="checkbox"
                        checked={selected.includes(g.ref)}
                        onChange={(e) => {
                          const on = e.target.checked;
                          select(on ? [...selected, g.ref] : selected.filter((k) => k !== g.ref));
                          if (!on) choose(Object.fromEntries(Object.entries(choices).filter(([, v]) => v !== g.ref)));
                        }}
                      />{" "}
                      Create for {g.tasks.join(", ")}
                    </label>
                    <input
                      aria-label={"Name for " + g.tasks.join(", ")}
                      maxLength={80}
                      value={names[g.ref]}
                      onChange={(e) => rename({ ...names, [g.ref]: e.target.value })}
                    />
                  </div>
                ))}
                {conflict && <p role="alert">Use distinct names, including archived workstreams, or keep the existing stream.</p>}
                <p>New workstreams can be empty. Select a creation to use it below.</p>
              </>
            )}
            <h3>Historical sessions</h3>
            <p>
              A pin overrides future automatic placement, including new work and checkout matches, until cleared. Native children follow. Independent reviews
              stay with their proposals.
            </p>
            {!rows.length && <p>No eligible historical sessions in this view.</p>}
            {rows.map((r) => {
              const title = view.titleOf(r.session),
                source = view.displayProject(view.personFor(r.session)!) ? "General" : "Unassigned";
              return (
                <div key={r.session} className="suggestRow">
                  <strong title={r.session}>{title}</strong> {hidden(r.session) && " · Archived"}
                  <div>
                    {source} → {r.target ? name(r.target) : r.reason === "ambiguous" ? "Needs review" : "Insufficient evidence"}{" "}
                    {r.children.length > 0 && " · " + r.children.length + " following"}
                  </div>
                  <details>
                    <summary>Evidence · {r.evidence.length}</summary>
                    {r.evidence.map((f) => (
                      <div key={f.claim + (f.proposal ?? "")}>
                        {f.task} · {f.role} · revision {f.revision} · claim {f.claim}
                        {f.proposal && " · proposal " + f.proposal}
                        {f.accepted && " · accepted at revision " + f.accepted}
                      </div>
                    ))}
                    {r.children.map((id) => (
                      <div key={id}>Follows · {view.titleOf(id)}</div>
                    ))}
                    {r.alternatives.length > 1 && <div>Alternatives · {r.alternatives.map(name).join(", ")}</div>}
                  </details>
                  {r.evidence.some((f) => f.role === "holder") && (
                    <select
                      aria-label={"Placement for " + title}
                      value={choices[r.session] ?? ""}
                      onChange={(e) => choose({ ...choices, [r.session]: e.target.value })}
                    >
                      <option value="">Keep automatic</option>
                      {options.map((o) => (
                        <option key={o.id} value={o.id}>
                          Pin to {o.name}
                          {o.id === r.target ? " (suggested)" : ""}
                        </option>
                      ))}
                    </select>
                  )}
                </div>
              );
            })}
            <div className="actions">
              <p>
                {creates.length} new workstreams · {pins.length} pins · preview only
              </p>
            </div>
          </fieldset>
        </>
      )}
    </div>
  );
}
