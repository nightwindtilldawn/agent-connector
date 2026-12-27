import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { GroupDecision, GroupEffects, GroupReceipt, GroupDraft, WorkstreamsSnapshot } from "../../src/api-types.ts";
import { GroupingCard, GroupingSession, Placement } from "./GroupingCards.tsx";
import { Actions, Badge, Button, Checkbox, CopyField, Disclosure, Notice, RefreshIcon, TextField } from "./ui/index.ts";
import { sessionTails } from "./session-labels.ts";
import "./grouping.css";
import { previewSummary } from "./groupingMetrics.ts";
import { archiveChoicesCurrent } from "./Sidebar.tsx";
import type { Organization } from "./organization.ts";
import { counted } from "./words.ts";
import type { workspace } from "./workspace.ts";

export const SUGGEST = "Suggest grouping";
export function GroupingPreview({
  project,
  view,
  org,
  snapshot,
  busy,
  bind,
  close,
}: {
  close: () => void;
  bind: (root: string, to: string) => void;
  project: string;
  view: ReturnType<typeof workspace>;
  org: Organization;
  snapshot: WorkstreamsSnapshot;
  busy: boolean;
}) {
  const [draft, setDraft] = useState<GroupDraft>();
  const [error, fail] = useState("");
  const [loading, load] = useState(false);
  const [refreshError, readFailed] = useState("");
  const explanation = useRef<HTMLDivElement>(null);
  const previewBody = useRef<HTMLDivElement>(null);
  const priorScroll = useRef(0);
  const reviewButton = useRef<HTMLButtonElement>(null);
  const top = useRef<HTMLHeadingElement>(null);
  const reviewHeading = useRef<HTMLHeadingElement>(null);

  const [revision, readAt] = useState(-1);
  const [archived, include] = useState(false);
  const [names, rename] = useState<Record<string, string>>({});
  const [selected, select] = useState<string[]>([]);
  const [choices, choose] = useState<Record<string, string>>({});
  const started = useRef(false);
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
  const tails = sessionTails(visible, view.titleOf);
  const stale = revision !== snapshot.revision || visibility !== scope;
  const hidden = (s: string) => view.archiveOwner.has(s);
  const available = (s: string) => !!view.personFor(s) && !view.tree.parentOf.has(s) && (archived || !hidden(s));
  const rows = draft?.rows.filter((r) => available(r.session)) ?? [];
  const streams = snapshot.workstreams.filter((w) => w.project === project && w.state === "active");
  const options = [
    ...streams.map((w) => ({ id: w.id, name: w.name })),
    ...(draft?.groups ?? []).filter((g) => selected.includes(g.ref)).map((g) => ({ id: g.ref, name: (names[g.ref].trim() || "Unnamed") + " · New" })),
  ];
  const name = (key: string) => options.find((w) => w.id === key)?.name ?? (key in names ? (names[key].trim() || "Unnamed") + " · New" : "Unavailable");
  const creates = selected.map((ref) => ({ ref, name: names[ref].trim() }));
  const pins = rows.flatMap((r) => (options.some((w) => w.id === choices[r.session]) ? [{ session: r.session, target: choices[r.session] }] : []));
  const conflict = creates.some(
    (c) =>
      !c.name || snapshot.workstreams.some((w) => w.project === project && w.name === c.name) || creates.filter((other) => c.name === other.name).length !== 1,
  );
  const [redirecting, redirect] = useState<string[]>([]);
  const clear = () => {
    redirect([]);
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
    const pending = !after && !!(creates.length + pins.length + redirecting.length);
    return (
      <Disclosure section chevron="end" summary="Git worktree suggestions" meta={<Badge>{current.length}</Badge>}>
        Binding can place future sessions and needs separate confirmation. Unbinding keeps verified matches. Pinned sessions stay pinned.
        {pending && <div>Apply or clear your selections before reviewing a binding.</div>}
        {current.map((t) => {
          const chosen = streams.find((w) => w.id === t.target);
          return (
            <div key={t.root} className="grouping-card ui-stack">
              <strong>{t.root}</strong>
              <div>{t.target ? (chosen?.name ?? (after ? "Target unavailable" : name(t.target) + " · create first")) : "No clear destination"}</div>
              <div>Evidence · {t.sessions.map(view.label).join(", ")}</div>
              {chosen && (
                <Actions>
                  <Button
                    wrap
                    disabled={busy || pending || (!after && stale)}
                    subject={JSON.stringify([snapshot.revision, t.root, chosen.id])}
                    onClick={() => bind(t.root, chosen.id)}
                  >
                    Review binding
                  </Button>
                </Actions>
              )}
            </div>
          );
        })}
      </Disclosure>
    );
  }
  const [stats, measure] = useState("");
  const summary = previewSummary(rows, reviewed, choices);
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
  const plan: GroupDecision | undefined = !draft
    ? undefined
    : reverse
      ? { action: "undo-grouping", receipt: reverse.id, project, visible, unpin, archive }
      : { action: "organize", draft: draft.id, project, visible, creates, pins };
  async function preview() {
    if (!plan || stale || busy || (!reverse && redirecting.length)) return;
    priorScroll.current = previewBody.current?.parentElement?.scrollTop ?? 0;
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
  const confirmation = review && { ...review.plan, fingerprint: review.fingerprint };
  async function commit() {
    if (!confirmation || !review || busy || review.visibility !== visibility || (!uncertain && stale)) return;
    try {
      verifyArchive();
    } catch (e) {
      fail(String(e));
      return;
    }
    fail("");
    try {
      const r = await org.change(confirmation, review.revision);
      if (r.groupReceipt?.id !== review.fingerprint) throw Error("Missing receipt. Check the recorded changes.");
      measure(review.plan.action === "organize" ? summary : "");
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
      readFailed("");
      reset();
      setDraft(undefined);
      clear();
    } catch (e) {
      lost(true);
      fail(String(e) + " Refresh to reconcile or check the exact same request again.");
    }
  }

  async function refresh() {
    if (busy || loading) return;
    started.current = true;
    load(true);
    readFailed("");
    try {
      verifyArchive();
      const result = await org.change({ action: "suggest", project, visible, preview: true }, snapshot.revision);
      const { draft } = result;
      if (!draft || draft.project !== project) throw Error("This engine does not support grouping suggestions.");
      if (!result.preview || result.changed || result.snapshot.revision !== snapshot.revision) throw Error("Preview changed. Refresh suggestions.");
      // Keep edits and the last receipt until a replacement has actually arrived.
      reset();
      clear();
      report(undefined);
      record(visibility);
      rename(Object.fromEntries(draft.groups.map((g) => [g.ref, g.name])));
      readAt(snapshot.revision);
      setDraft(draft);
    } catch (e) {
      readFailed(String(e));
    } finally {
      load(false);
    }
  }
  useEffect(() => {
    if (!started.current && !busy) void refresh();
  });
  useLayoutEffect(() => {
    if (scope && scope !== visibility) {
      record("");
      setReview(undefined);
    }
  }, [scope, visibility]);
  const step = review ? "review" : reverse ? "undo" : last ? "receipt" : "choices";
  const previous = useRef(step);
  useLayoutEffect(() => {
    if (step === previous.current) return;
    const prior = previous.current;
    previous.current = step;
    if (prior === "review" && !stale && !last) {
      const scroller = previewBody.current?.parentElement;
      if (scroller) scroller.scrollTop = priorScroll.current;
      reviewButton.current?.focus();
    } else {
      const heading = step === "review" ? reviewHeading.current : top.current;
      heading?.focus({ preventScroll: true });
      heading?.scrollIntoView({ block: "start" });
    }
  }, [step, stale, last]);
  useLayoutEffect(() => {
    if (error) explanation.current?.scrollIntoView({ block: "nearest" });
  }, [error]);

  const back = useCallback(() => {
    if (busy) return;
    lost(false);
    setReview(undefined);
    fail("");
  }, [busy]);
  useEffect(() => {
    const dialog = previewBody.current?.closest("dialog");
    if (!dialog || !review) return;
    const exitReview = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented && (e.target as Element).closest("dialog") === dialog) {
        e.preventDefault();
        e.stopPropagation();
        if (!e.repeat) back();
      }
    };
    dialog.addEventListener("keydown", exitReview);
    return () => dialog.removeEventListener("keydown", exitReview);
  }, [review, back]);
  function place(session: string, value: string, incomplete = false) {
    redirect((old) => (incomplete ? [...new Set([...old, session])] : old.filter((k) => k !== session)));
    choose({ ...choices, [session]: value === "automatic" ? "" : value });
    setReviewed(value ? [...new Set([...reviewed, session])] : reviewed.filter((k) => k !== session));
  }
  const source = (id: string) => {
    const person = view.personFor(id);
    if (!person) return "Automatic";
    const stream = view.displayStream(person);
    return stream ? (view.streams.find((w) => w.id === stream)?.name ?? "Automatic") : view.displayProject(person) !== undefined ? "General" : "Unassigned";
  };
  const errorNotice = error && (
    <div ref={explanation}>
      <Notice tone="danger">{error}</Notice>
    </div>
  );
  const staleNotice = <Notice tone="warning">The organization or visible sessions changed. Refresh suggestions before continuing.</Notice>;
  const effects = [creates.length && counted(creates.length, "new workstream"), pins.length && counted(pins.length, "pin")].filter(Boolean).join(" · ");

  const projectTitle = view.projects.find((p) => p.id === project)?.name ?? project;
  function renderReview() {
    if (!review || review.visibility !== visibility || scope !== visibility) return null;
    const grouping = review.plan.action === "organize";
    return (
      <div className="grouping-preview">
        <div className="grouping-body ui-stack">
          <h3 ref={reviewHeading} tabIndex={-1}>
            {grouping ? "Review grouping" : "Review undo"}
          </h3>
          <div className="grouping-project">
            <strong>Project · {projectTitle}</strong>
            <CopyField label="Project path" value={project} />
          </div>
          {stale && staleNotice}
          {review.effects.creates.map((key) => (
            <div key={key}>Create workstream “{key}”</div>
          ))}
          {review.effects.placements.map((x) => (
            <article key={x.session} className="grouping-card ui-stack">
              <GroupingSession view={view} session={x.session} tail={tails.get(x.session)} />
              <Placement from={grouping ? source(x.session) : x.before} to={x.after} />
              {x.children.map((id) => (
                <div key={id}>
                  Follows · {view.label(id)}
                  {hidden(id) && " · Archived"}
                </div>
              ))}
            </article>
          ))}
          {review.effects.archive.map((key) => (
            <div key={key}>Archive “{key}”</div>
          ))}
          <div>
            {grouping
              ? "Changes are shared across devices. Pins override automatic placement from new work and checkout matches until cleared. Child sessions follow. Independent reviews stay with their proposals."
              : "Only the selected changes will be reversed across devices. The rest stay available in recent batches. Child sessions follow their parent."}{" "}
            Tasks, visibility and permissions stay unchanged.
          </div>
          {errorNotice}
        </div>
        <div className="grouping-footer">
          <Actions align="end" block>
            <Button wrap variant="quiet" disabled={busy} onClick={back}>
              Back
            </Button>
            <Button
              wrap
              variant="primary"
              subject={JSON.stringify([review.revision, confirmation])}
              disabled={busy || (!uncertain && stale)}
              onClick={() => void commit()}
            >
              {uncertain ? "Retry exact request" : grouping ? (creates.length && pins.length ? "Apply selected changes" : "Apply " + effects) : "Confirm undo"}
            </Button>
          </Actions>
        </div>
      </div>
    );
  }
  const reviewPanel = renderReview();
  const current = draft && !stale ? draft : undefined;
  const count = rows.filter((r) => r.target).length;
  const omitted = current ? current.rows.length - rows.length : 0;
  const exceptions =
    current &&
    [
      current.protected && current.protected + " protected or unverifiable",
      omitted && omitted + " hidden or unavailable",
      current.overflow && current.overflow + " beyond the preview limit",
    ]
      .filter(Boolean)
      .join(" · ");
  const ready = !busy && !loading && !!current && !reviewPanel;
  // Native disclosures retain their state while the confirmation is open.
  return (
    <>
      {reviewPanel}
      <div ref={previewBody} className="grouping-preview" hidden={!!reviewPanel}>
        <div className="grouping-body ui-stack">
          <div className="grouping-line">
            <div>
              <h3 ref={top} tabIndex={-1} aria-live="polite">
                {loading ? "Finding suggestions…" : current ? counted(count, "suggested placement") : last ? "Grouping recorded" : "Grouping preview"}
              </h3>
              <Disclosure summary={"Project · " + projectTitle}>
                <CopyField label="Project path" value={project} />
              </Disclosure>
            </div>
            <Button
              wrap
              busy={loading}
              icon={<RefreshIcon />}
              disabled={busy && !loading}
              subject={JSON.stringify([project, snapshot.revision, visibility])}
              onClick={() => void refresh()}
            >
              Refresh
            </Button>
          </div>
          {refreshError && <Notice tone="danger">{refreshError}</Notice>}
          {last && (
            <Notice tone="success">
              Recorded · batch {last.revision} · {counted(last.pins.length, "placement")} · {counted(last.streams.length, "workstream")}. {stats} Refresh to
              review undo.
            </Notice>
          )}
          {last && last.revision === snapshot.revision && scope === visibility && checkoutList(tips, true)}
          {draft && stale && staleNotice}
          {exceptions && (
            <Notice tone="warning" live={false}>
              Excluded from this preview · {exceptions}
            </Notice>
          )}
          {current && reverse && (
            <fieldset className="ui-fieldset grouping-undo" disabled={!ready}>
              <legend className="ui-legend">Undo batch {reverse.revision}</legend>
              <div className="ui-stack">
                {reverse.pins.map((p) => (
                  <Checkbox
                    key={p.session}
                    multiline
                    checked={unpin.includes(p.session)}
                    disabled={!available(p.session)}
                    onChange={() => remove(toggle(unpin, p.session))}
                    label={
                      available(p.session)
                        ? view.label(p.session) + (hidden(p.session) ? " · Archived" : "") + " · " + actualName(p.target) + " → Automatic"
                        : "Hidden or unavailable"
                    }
                  />
                ))}
                {reverse.streams.map((id) => (
                  <Checkbox
                    key={id}
                    multiline
                    checked={archive.includes(id)}
                    onChange={() => retire(toggle(archive, id))}
                    label={"Archive " + actualName(id) + " if unused"}
                  />
                ))}
              </div>
            </fieldset>
          )}

          {current && !reverse && (
            <>
              {current.groups.length > 0 && (
                <fieldset className="ui-fieldset grouping-proposals" disabled={!ready}>
                  <legend className="ui-legend">Proposed workstreams</legend>
                  <div className="ui-stack">
                    <div className="grouping-note">Select a creation to pin sessions to it below. A new workstream can start empty.</div>
                    {current.groups.map((g) => (
                      <div key={g.ref} className="grouping-card ui-stack">
                        <Checkbox
                          multiline
                          label={"Create for " + g.tasks.join(", ")}
                          checked={selected.includes(g.ref)}
                          onChange={(e) => {
                            select(toggle(selected, g.ref));
                            if (!e.target.checked) {
                              setReviewed(reviewed.filter((session) => choices[session] !== g.ref));
                              choose(Object.fromEntries(Object.entries(choices).filter(([, v]) => v !== g.ref)));
                            }
                          }}
                        />
                        <TextField
                          label="Workstream name"
                          aria-label={"Name for " + g.tasks.join(", ")}
                          maxLength={80}
                          value={names[g.ref]}
                          onChange={(e) => rename({ ...names, [g.ref]: e.target.value })}
                        />
                      </div>
                    ))}
                    {conflict && <Notice tone="danger">Use distinct, nonempty names, including archived workstreams, or keep the existing workstream.</Notice>}
                  </div>
                </fieldset>
              )}
              {!rows.length && <div>No eligible historical sessions in this view.</div>}
              {rows.length > 0 && (
                <fieldset className="ui-fieldset" disabled={!ready}>
                  <legend className="ui-visually-hidden">Historical sessions</legend>
                  <div className="ui-stack">
                    {rows.map((r) => (
                      <GroupingCard
                        key={r.session}
                        row={r}
                        view={view}
                        tail={tails.get(r.session)}
                        source={source(r.session)}
                        name={name}
                        options={options}
                        choice={choices[r.session] || (reviewed.includes(r.session) ? "automatic" : "")}
                        sourceId={view.displayStream(view.personFor(r.session)!) ?? undefined}
                        redirecting={redirecting.includes(r.session)}
                        choose={(value, incomplete) => place(r.session, value, incomplete)}
                      />
                    ))}
                  </div>
                </fieldset>
              )}
              {checkoutList(current.checkouts ?? [])}
            </>
          )}
          {!!current?.recent?.length && !reverse && (
            <Disclosure section summary="Undo previous grouping" meta="Last 20 batches">
              <div className="grouping-note">Starting an undo clears uncommitted grouping choices.</div>
              {current.recent.map((item) => (
                <Actions key={item.id}>
                  <Button
                    wrap
                    disabled={!ready}
                    subject={item.id}
                    onClick={() => {
                      reset();
                      clear();
                      undo(item);
                    }}
                  >
                    Review batch {item.revision} · {item.pins.length} pins · {item.streams.length} created
                  </Button>
                </Actions>
              ))}
            </Disclosure>
          )}
          <Disclosure section className="grouping-settings" chevron="end" summary="Preview settings and counts">
            <Checkbox
              checked={archived}
              disabled={busy || loading}
              label="Include archived branches in this preview"
              help="Changing this option clears the preview. Refresh to update it. Archive settings stay unchanged."
              onChange={(e) => {
                include(e.target.checked);
                setTips([]);
                reset();
                clear();
                setDraft(undefined);
                readFailed("");
              }}
            />
            {current && (
              <>
                <div>
                  {counted(rows.length, "top-level session")} shown · {current.protected} protected or unverifiable · {omitted} hidden or unavailable
                </div>
                {!reverse && (
                  <div aria-live="polite">
                    {summary} · {counted(creates.length, "new workstream")}
                  </div>
                )}
              </>
            )}
          </Disclosure>
          <div className="grouping-note">Placements are shared. Closing discards uncommitted choices.</div>
          {!reviewPanel && errorNotice}
        </div>
        <div className="grouping-footer">
          {current && !reverse && (
            <span className="grouping-note" aria-live="polite">
              {redirecting.length ? "Choose a destination" : effects ? effects + " selected" : "No changes selected"}
            </span>
          )}
          <Actions align="end">
            {current && reverse ? (
              <Button
                wrap
                variant="quiet"
                disabled={busy}
                onClick={() => {
                  reset();
                  clear();
                }}
              >
                Cancel undo
              </Button>
            ) : (
              <Button wrap variant="quiet" onClick={close}>
                Close
              </Button>
            )}
            {current && (
              <Button
                wrap
                ref={reviewButton}
                variant="primary"
                disabled={!ready || (reverse ? !(unpin.length + archive.length) : conflict || !!redirecting.length || !effects)}
                subject={JSON.stringify([revision, plan])}
                onClick={() => void preview()}
              >
                {reverse ? "Preview undo" : "Review changes"}
              </Button>
            )}
          </Actions>
        </div>
      </div>
    </>
  );
}
