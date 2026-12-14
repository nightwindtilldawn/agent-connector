import { useRef, useState } from "react";
import type { GroupDecision, GroupEffects, GroupReceipt, GroupDraft, WorkstreamsSnapshot } from "../../src/api-types.ts";
import { archiveChoicesCurrent } from "./Sidebar.tsx";
import type { Organization } from "./organization.ts";
import type { workspace } from "./workspace.ts";

const counted = (n: number, what: string) => n + " " + what + (n === 1 ? "" : "s");
export const SUGGEST = "Suggest grouping";
export function GroupingPreview({
  project,
  view,
  org,
  snapshot,
  busy,
  bind,
}: {
  bind: (root: string, to: string) => void;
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
  const visibility = JSON.stringify([
    visible,
    archived,
    [...view.archiveOwner.keys()].sort(),
    view.sessions.map((s) => [s.key, s.parentKey, s.project]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    view.tasks.map((t) => [t.id, t.project, t.revision, t.claim?.id, t.proposal?.id]),
    view.reviews.map((r) => [r.id, r.state]),
  ]);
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
  const [tips, setTips] = useState<NonNullable<GroupDraft["checkouts"]>>([]);
  const [review, setReview] = useState<{ effects: GroupEffects; plan: GroupDecision; fingerprint: string; revision: number; visibility: string }>();
  const [last, report] = useState<GroupReceipt>();
  const [reverse, undo] = useState<GroupReceipt>();
  const [unpin, remove] = useState<string[]>([]);
  const [archive, retire] = useState<string[]>([]);
  const [uncertain, lost] = useState(false);
  const [reviewed, setReviewed] = useState<string[]>([]);
  function checkoutList(tips: NonNullable<GroupDraft["checkouts"]>, after = false) {
    const current = tips.filter((t) => t.sessions.every(available) && snapshot.suggestions.some((s) => s.project === project && s.root === t.root));
    if (!current.length) return null;
    return (
      <details>
        <summary>Git worktree suggestions ({current.length})</summary>
        <p>Separate confirmation required. Binding can place future sessions. Unbinding keeps verified matches. Pinned sessions stay pinned.</p>
        {current.map((t) => {
          const chosen = streams.find((w) => w.id === t.target);
          return (
            <div key={t.root} className="suggestRow">
              <strong>{t.root}</strong>
              <p>{t.target ? (chosen?.name ?? (after ? "Target unavailable" : name(t.target) + " · create first")) : "No clear destination"}</p>
              <p>Evidence · {t.sessions.map(view.titleOf).join(", ")}</p>
              {chosen && (
                <button
                  type="button"
                  className="wb-btn outline"
                  disabled={busy || (!after && (stale || !!(creates.length + pins.length)))}
                  onClick={() => bind(t.root, chosen.id)}
                >
                  Review binding
                </button>
              )}
            </div>
          );
        })}
      </details>
    );
  }
  const [stats, measure] = useState("");
  const toggle = (list: string[], id: string) => (list.includes(id) ? list.filter((x) => x !== id) : [...list, id]);
  const actualName = (id: string) => snapshot.workstreams.find((w) => w.id === id)?.name ?? id;

  function reset() {
    setReview(undefined);
    undo(undefined);
    remove([]);
    retire([]);
    lost(false);
    setReviewed([]);
  }
  function verifyArchive() {
    if (!archiveChoicesCurrent(view.sessions)) throw Error("Archive settings changed or could not be verified. Reload this window before grouping.");
  }
  async function preview() {
    if (!draft || stale || busy) return;
    const plan: GroupDecision = reverse
      ? { action: "undo-grouping", receipt: reverse.id, project, visible, unpin, archive }
      : { action: "organize", draft: draft.id, project, visible, creates, pins };
    fail("");
    try {
      verifyArchive();
      const result = await org.change({ ...plan, preview: true }, revision);
      if (result.preview !== true || !result.effects || !result.fingerprint || result.changed || result.snapshot.revision !== revision)
        throw Error("Preview changed. Refresh suggestions.");
      setReview({ plan, effects: result.effects, fingerprint: result.fingerprint, revision, visibility });
    } catch (e) {
      fail(String(e));
    }
  }
  async function commit() {
    if (!review || busy || review.visibility !== visibility || (!uncertain && stale)) return;
    try {
      verifyArchive();
    } catch (e) {
      fail(String(e));
      return;
    }
    fail("");
    try {
      const r = await org.change({ ...review.plan, fingerprint: review.fingerprint }, review.revision);
      if (r.groupReceipt?.id !== review.fingerprint) throw Error("Missing receipt. Check the recorded changes.");
      if (review.plan.action === "organize") {
        const judged = rows.filter((row) => row.target && reviewed.includes(row.session));
        const redirected = judged.filter((row) => choices[row.session] && choices[row.session] !== row.target).length;
        const kept = judged.filter((row) => !choices[row.session]).length;
        measure(
          judged.length
            ? counted(judged.length, "proposal") +
                " reviewed · " +
                redirected +
                " redirected · " +
                kept +
                " kept automatic" +
                (judged.length >= 30 ? " · " + ((100 * redirected) / judged.length).toFixed(1) + "% redirected" : "") +
                " · " +
                rows.filter((r) => r.target && !reviewed.includes(r.session)).length +
                " unreviewed"
            : "",
        );
      } else measure("");
      const result = r.groupReceipt;
      const prior = review.plan.action === "organize" ? review.plan.creates : [];
      setTips(
        (draft?.checkouts ?? [])
          .filter((t) => review.plan.action === "organize" && t.sessions.every((k) => !reviewed.includes(k) || choices[k] === t.target))
          .map((t) => {
            const i = prior.findIndex((c) => c.ref === t.target);
            return i < 0 ? t : { ...t, target: result.streams[i] };
          }),
      );
      report(result);
      reset();
      setDraft(undefined);
      clear();
    } catch (e) {
      lost(true);
      fail(String(e) + " Refresh to reconcile or check the exact same request again.");
    }
  }
  if (review && review.visibility === visibility) {
    const p = review.plan;
    return (
      <div className="orgForm">
        <h3>{p.action === "organize" ? "Review selected changes" : "Review undo"}</h3>
        {error && <p role="alert">{error}</p>}
        {stale && <p role="alert">The organization or visible sessions changed. Refresh suggestions.</p>}
        {review.effects.creates.map((key) => (
          <p key={key}>Create “{key}”</p>
        ))}
        {review.effects.placements.map((x) => (
          <div key={x.session}>
            <strong>
              {view.titleOf(x.session)}
              {hidden(x.session) && " · Archived"}
            </strong>
            <p>
              {x.before === "Automatic" ? (view.displayProject(view.personFor(x.session)!) ? "General" : "Unassigned") : x.before} → {x.after}
            </p>
            {x.children.map((id) => (
              <p key={id}>Follows · {view.titleOf(id)}</p>
            ))}
          </div>
        ))}
        {review.effects.archive.map((key) => (
          <p key={key}>Archive “{key}”</p>
        ))}
        {p.action === "organize" ? (
          <p>Shared across devices. Pins override future automatic placement. Tasks, reviews, visibility and permissions stay unchanged.</p>
        ) : (
          <p>Only selected changes will be reversed. Unselected changes remain available in recent batches.</p>
        )}
        <button
          type="button"
          className="wb-btn outline"
          disabled={busy}
          onClick={() => {
            lost(false);
            setReview(undefined);
            fail("");
          }}
        >
          Back
        </button>
        <button
          type="button"
          className="wb-btn primary"
          disabled={busy || review.visibility !== visibility || (!uncertain && stale)}
          onClick={() => void commit()}
        >
          {uncertain ? "Retry exact request" : p.action === "organize" ? "Apply selected changes" : "Confirm undo"}
        </button>
      </div>
    );
  }
  async function refresh() {
    reset();
    report(undefined);
    const request = ++sequence.current;
    clear();
    setDraft(undefined);
    try {
      verifyArchive();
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
      {last && (
        <p role="status">
          Recorded · batch {last.revision} · {counted(last.pins.length, "placement")} · {counted(last.streams.length, "workstream")}. {stats} Refresh to review
          undo.
        </p>
      )}
      {last && last.revision === snapshot.revision && scope === visibility && checkoutList(tips, true)}
      <p>Uses task relationships in this project on this device. No conversations or provider calls. Placements are shared. Tasks stay put.</p>
      <label>
        <input
          type="checkbox"
          checked={archived}
          disabled={busy}
          onChange={(e) => {
            include(e.target.checked);
            setTips([]);
            reset();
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
              {counted(rows.length, "top-level session")} shown · {draft.protected} protected or unverifiable · {draft.rows.length - rows.length} hidden or
              unavailable
            </p>
            {!!draft.overflow && <p>{draft.overflow} more sessions exceed the preview limit.</p>}
            {checkoutList(draft.checkouts ?? [])}
            {draft.recent?.length ? (
              <details>
                <summary>Undo previous grouping · last 20 batches</summary>
                {draft.recent.map((item) => (
                  <p key={item.id}>
                    <button
                      className="wb-btn outline"
                      type="button"
                      onClick={() => {
                        reset();
                        clear();
                        undo(item);
                      }}
                    >
                      Review batch {item.revision} · {item.pins.length} pins · {item.streams.length} created
                    </button>
                  </p>
                ))}
              </details>
            ) : null}
            {reverse ? (
              <>
                <h3>Undo batch {reverse.revision}</h3>
                {reverse.pins.map((p) => (
                  <label key={p.session}>
                    <input
                      type="checkbox"
                      checked={unpin.includes(p.session)}
                      disabled={!available(p.session)}
                      onChange={() => remove(toggle(unpin, p.session))}
                    />{" "}
                    {available(p.session) ? view.titleOf(p.session) + " · " + actualName(p.target) + " → Automatic" : "Hidden or unavailable"}
                  </label>
                ))}
                {reverse.streams.map((id) => (
                  <label key={id}>
                    <input type="checkbox" checked={archive.includes(id)} onChange={() => retire(toggle(archive, id))} /> Archive {actualName(id)} if unused
                  </label>
                ))}
                <button type="button" className="wb-btn outline" onClick={() => reset()}>
                  Cancel undo
                </button>
                <button type="button" className="wb-btn primary" disabled={!(unpin.length + archive.length)} onClick={() => void preview()}>
                  Preview undo
                </button>
              </>
            ) : (
              <>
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
                              if (!on) {
                                setReviewed(reviewed.filter((session) => choices[session] !== g.ref));
                                choose(Object.fromEntries(Object.entries(choices).filter(([, v]) => v !== g.ref)));
                              }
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
                  A pin overrides future automatic placement, including new work and checkout matches, until cleared. Native children follow. Independent
                  reviews stay with their proposals.
                </p>
                {!rows.length && <p>No eligible historical sessions in this view.</p>}
                {!stale &&
                  rows.map((r) => {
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
                            <div key={f.review ?? f.claim}>
                              {f.task} · {f.kind === "claim" ? "Held" : "Reviewed"} · revision {f.revision} · claim {f.claim}
                              {f.proposal && " · proposal " + f.proposal + " at revision " + f.proposalRevision}
                              {f.review && " · review " + f.review}
                              {f.accepted && " · accepted at revision " + f.accepted}
                            </div>
                          ))}
                          {r.children.map((id) => (
                            <div key={id}>Follows · {view.titleOf(id)}</div>
                          ))}
                          {r.alternatives.length > 1 && <div>Alternatives · {r.alternatives.map(name).join(", ")}</div>}
                        </details>
                        {r.evidence.some((f) => f.kind === "claim") && (
                          <select
                            aria-label={"Placement for " + title}
                            value={choices[r.session] ?? ""}
                            onChange={(e) => {
                              choose({ ...choices, [r.session]: e.target.value });
                              setReviewed([...new Set([...reviewed, r.session])]);
                            }}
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
                    {counted(creates.length, "new workstream")} · {counted(pins.length, "pin")} selected
                  </p>
                  <button className="wb-btn primary" type="button" disabled={conflict || !(creates.length + pins.length)} onClick={() => void preview()}>
                    Review selected changes
                  </button>
                </div>
              </>
            )}
          </fieldset>
        </>
      )}
    </div>
  );
}
