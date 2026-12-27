import { CheckoutFolders } from "./CheckoutFolders.tsx";
// The owner's controls for the shared grouping (docs/workbench-workstreams-and-board-transition.md): making, naming,
// ordering, archiving and restoring workstreams, binding checkouts to them, and choosing where top sessions are shown.
// Every change goes through Organization (organization.ts), at the revision shown. They only change navigation.
import { type ReactNode, useLayoutEffect, useRef, useState } from "react";
import type { WorkstreamBindingView, WorkstreamsSnapshot, WorkstreamView } from "../../src/api-types.ts";
import { initiativeKey } from "../../src/workstream-name.ts";
import { sessionTails } from "./session-labels.ts";
import { placedBy } from "./session-places.ts";
import { GROUPING_LIMITS } from "../../src/browser-grouping.ts";
import { projectName } from "./api.ts";
import { counted } from "./words.ts";
import { type CheckoutOutcome, type CheckoutPreview, type CheckoutRequest, type Organization, placeValue, reordered } from "./organization.ts";
import { folderLabels } from "./folder-labels.ts";
import {
  Button,
  TextArea,
  NavRow,
  IconButton,
  ChevronDownIcon,
  MoveIcon,
  ArchiveIcon,
  InfoHelp,
  PlusIcon,
  Disclosure,
  CopyField,
  TextField,
  Select,
} from "./ui/index.ts";
import { defaultStream, needsOwner, type Placement, type workspace } from "./workspace.ts";

type View = ReturnType<typeof workspace>;
/** Runs a change. The page shows a refusal in its own words, and reads everything again. */
type Run = (change: () => unknown) => Promise<void>;

/** A button that keeps its place, and the keyboard's, while it can't be used. */
/** `subject`: what a press settles, where a refresh can change that under it. The shared button then holds a press to it. */
export function Action({
  off,
  act,
  label,
  primary,
  subject,
  children,
}: {
  off?: boolean;
  act: () => void;
  label?: string;
  primary?: boolean;
  subject?: string;
  children: ReactNode;
}) {
  if (subject !== undefined)
    return (
      <Button variant={primary ? "primary" : "secondary"} subject={subject} aria-label={label} aria-disabled={off || undefined} onClick={() => !off && act()}>
        {children}
      </Button>
    );
  return (
    <button
      type="button"
      className={"wb-btn " + (primary ? "primary" : "outline")}
      aria-label={label}
      aria-disabled={off || undefined}
      onClick={() => {
        if (!off) act();
      }}
    >
      {children}
    </button>
  );
}

/** What the owner typed or chose over `from`. It is dropped when that changes elsewhere, so nothing is saved over unseen. */
export function useDraft(from: string) {
  const [draft, set] = useState({ from, value: from });
  if (draft.from !== from) set({ from, value: from });
  return [draft.from === from ? draft.value : from, (value: string) => set({ from, value })] as const;
}

// ---- workstreams ----

const projectOf = (view: View, id: string) => view.projects.find((p) => p.id === id)?.name ?? (id ? projectName(id) : "No project");

export const CREATE_JOIN = "Create & Join Workstream";

export function NewWorkstream({
  view,
  project,
  locked,
  create,
  join,
}: {
  view: View;
  project: string;
  locked: boolean;
  create: (project: string, name: string) => void;
  join?: string;
}) {
  const [at, setAt] = useState(project);
  const [replace, setReplace] = useState(false);
  const [name, setName] = useState("");
  const prior = join ? view.choiceOf(join) : undefined;
  const key = join && initiativeKey(name.trim());
  const duplicate = key && view.streams.find((s) => s.project === at && s.id !== defaultStream(s.project) && initiativeKey(s.name) === key);
  const problem =
    !join || !name.trim()
      ? ""
      : !key
        ? "Use a plain name without formatting controls."
        : duplicate
          ? duplicate.archived
            ? "That name is archived. Review archived workstreams before creating another."
            : "That workstream already exists. Select it under Display under instead."
          : "";
  const ready = !locked && !!name.trim() && !problem && (!prior || replace);
  // Work with no project is always offered, and the project chosen never leaves the list by itself.
  const projects = [...new Set([...view.projects.map((p) => p.id), at, ""])];
  return (
    <form
      className="orgForm"
      onSubmit={(e) => {
        e.preventDefault();
        if (ready) create(at, name.trim());
      }}
    >
      {join ? (
        <>
          <div>
            <SessionName view={view} id={join} />
          </div>
          <p>Current placement: {explained(view, view.placementOf(join))}</p>
        </>
      ) : (
        <p>It groups tasks and sessions of one project, and can stay empty. It only changes navigation.</p>
      )}
      <label>
        Project
        <select
          name="project"
          value={at}
          onChange={(e) => {
            setAt(e.target.value);
            setReplace(false);
          }}
        >
          {projects.map((id) => (
            <option key={id} value={id} title={id}>
              {join && id ? id : projectOf(view, id)}
            </option>
          ))}
        </select>
      </label>
      <label>
        Name
        <input
          name="name"
          required
          maxLength={GROUPING_LIMITS.label}
          value={name}
          aria-invalid={!!problem || undefined}
          aria-describedby={problem ? "join-name-error" : undefined}
          onChange={(e) => setName(e.target.value)}
        />
      </label>
      {problem && (
        <small role="alert" id="join-name-error">
          {problem}
        </small>
      )}
      {join && (
        <>
          <p>
            This pins the session to the new workstream until you change its placement or choose Automatic. Child sessions follow it. Permissions and tasks stay
            unchanged.
          </p>
          {prior && (
            <label>
              <input type="checkbox" checked={replace} onChange={(e) => setReplace(e.target.checked)} /> Replace my current placement
            </label>
          )}
        </>
      )}
      <div className="actions">
        <button type="submit" className="wb-btn primary" aria-disabled={(join ? !ready : locked) || undefined} disabled={join ? !ready : undefined}>
          {join ? CREATE_JOIN : "Create workstream"}
        </button>
      </div>
    </form>
  );
}

/** A workstream's own controls. An archived one can be restored, and its sessions moved out. */
export function ManageWorkstream({
  org,
  snapshot,
  stream,
  beside,
  locked,
  run,
  say,
  movable,
  archive,
  move,
}: {
  org: Organization;
  snapshot: WorkstreamsSnapshot;
  stream: WorkstreamView;
  /** Whether a workstream is listed with this one, so that a step in the order is a step in the list. */
  beside: (id: string) => boolean;
  locked: boolean;
  movable: number;
  run: (change: () => unknown, local?: (msg: string) => void) => Promise<void>;
  say: (message: string) => void;
  archive: () => void;
  /** Absent when it has no session that can be moved. */
  move?: () => void;
}) {
  const archived = stream.state === "archived";
  const peers = snapshot.workstreams.filter((w) => w.project === stream.project && w.state === "active");
  const taken = archived && peers.some((w) => w.name === stream.name);
  const [name, setName] = useDraft(taken ? "" : stream.name);
  const listed = peers.filter((w) => w.id === stream.id || beside(w.id));
  const to = name.trim();
  const rename = () => org.change({ action: "rename", workstream: stream.id, name: to });
  async function restore() {
    const { snapshot: now } = await org.change({ action: "restore", workstream: stream.id, ...(to !== stream.name && { name: to }) });
    const off = now.bindings.filter((b) => b.workstream === stream.id && b.state === "inactive").length;
    if (off) say(`“${to}” is restored. ${counted(off, "checkout")} stayed inactive: its Checkouts say why.`);
  }
  const [error, report] = useState("");
  const step = (by: -1 | 1, text: string) => {
    const order = reordered(snapshot, stream.id, by, beside);
    return (
      <IconButton
        label={text}
        icon={<ChevronDownIcon className={by === -1 ? "step-up" : undefined} />}
        aria-disabled={locked || !order || undefined}
        subject={JSON.stringify(order)}
        onClick={() => !locked && order && void run(() => org.change({ action: "reorder", project: stream.project || null, order }), report)}
      />
    );
  };
  const disabled = locked || !to || (!archived && to === stream.name);
  return (
    <div className="stream-management">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!disabled) void run(archived ? restore : rename, report);
        }}
      >
        <TextArea
          label={archived ? "Restore as" : "Workstream name"}
          rows={2}
          name="name"
          required
          maxLength={GROUPING_LIMITS.label}
          value={name}
          onChange={(e) => setName(e.target.value.replace(/[\r\n]/g, ""))}
        />
        {taken && <small>An active workstream here is named “{stream.name}”. Type another name.</small>}
        {archived && <small>Its tasks, sessions and checkouts are as you left them. Each checkout is verified again before it places sessions.</small>}
        <Button type="submit" disabled={disabled}>
          {archived ? "Restore" : "Save name"}
        </Button>
      </form>
      {error && <p role="alert">{error}</p>}
      {!archived && (
        <section>
          <h3>Position</h3>
          <div className="stream-position">
            <span role="status">
              {listed.findIndex((w) => w.id === stream.id) + 1} of {listed.length}
            </span>
            {step(-1, "Move up")}
            {step(1, "Move down")}
          </div>
        </section>
      )}
      {move && (
        <div className="stream-links">
          <NavRow label="Move sessions" icon={<MoveIcon />} summary={String(movable)} onOpen={move} disabled={locked} />
        </div>
      )}
      {!archived && (
        <section>
          <Button wrap variant="danger-quiet" icon={<ArchiveIcon />} disabled={locked} onClick={archive}>
            Archive workstream
          </Button>
        </section>
      )}
    </div>
  );
}

export function ArchiveWorkstream({
  view,
  snapshot,
  stream,
  locked,
  confirm,
}: {
  view: View;
  snapshot: WorkstreamsSnapshot;
  stream: WorkstreamView;
  locked: boolean;
  confirm: () => void;
}) {
  if (stream.state === "archived") return <p>“{stream.name}” is archived.</p>;
  const tasks = view.scope(stream.id);
  const decisions = tasks.filter(needsOwner).length;
  const bound = snapshot.bindings.filter((b) => b.workstream === stream.id && b.state === "active").length;
  return (
    <div className="orgForm">
      <h2>{stream.name}</h2>
      <p>
        {counted(tasks.length, "task")} and {counted(view.members(stream.id).length, "session")} stay in it, readable under Archived workstreams.
      </p>
      {decisions > 0 && <p>{counted(decisions, "task")} still waiting for you stay under Task decisions.</p>}
      {bound > 0 && <p>{counted(bound, "checkout")} will place no new session until you restore it.</p>}
      <p>No task is cancelled, no claim ends, and no session is stopped or archived.</p>
      <div className="actions">
        <Action primary off={locked} act={confirm}>
          Archive workstream
        </Action>
      </div>
    </div>
  );
}

// ---- where sessions are shown ----

function placeName(view: View, { stream, project }: Pick<Placement, "stream" | "project">) {
  const at = stream ? view.streams.find((x) => x.id === stream) : undefined;
  if (at) return projectOf(view, at.project) + " / " + at.name + (at.archived ? " (archived)" : "");
  return project === undefined ? "Unassigned" : projectOf(view, project) + " / General";
}
const WHY: Record<Placement["source"], string> = {
  choice: "You chose this place.",
  match: "The engine verified its checkout for that workstream.",
  work: "Its current claim or review is there.",
  automatic: "Session organization placed it.",
  folder: "The engine places its folder in that project.",
  records: "Its task records and live roles name only that project.",
  none: "No project is known for it.",
};
const explained = (view: View, place: Placement) => placeName(view, place) + ". " + (place.automatic ? placedBy(place.automatic) : WHY[place.source]);

/** What Automatic would come to, as far as it is known here. What only the engine can verify is said to be so. */
function automatic(view: View, key: string) {
  const { retained, unverified, otherwise } = view.automaticOf(key);
  if (retained)
    return `The engine checks its earlier verified match again. If it holds: ${placeName(view, { stream: retained })}. If not: ${explained(view, otherwise)}`;
  if (unverified) return `If the engine verifies its folder in a bound checkout, it shows in that workstream. If not: ${explained(view, otherwise)}`;
  return "Automatic: " + explained(view, otherwise);
}

/** A session in a list to confirm: its title, and its key, since two sessions can have the same title and place. */
function SessionName({ view, id, tail }: { view: View; id: string; tail?: string }) {
  const title = view.titleOf(id);
  return (
    <>
      {title}
      {tail && " · " + tail}
      {title !== id && (
        <Disclosure summary="Session key">
          <CopyField label="Session key" value={id} />
        </Disclosure>
      )}
    </>
  );
}

const ASK = "ask";
/** A placement that isn't saved yet, as the owner reviewed it. */
interface Reviewed {
  /** The place chosen. Null: none yet, or it was dropped. */
  to: string | null;
  /** The sessions chosen, each with what decided its place then. */
  seen: Map<string, string>;
  /** Something about them changed since. It holds until the owner reviews them again, even if all is as it was. */
  stale: boolean;
  /** The place chosen was taken back, because it or the session changed. */
  dropped: boolean;
}
/**
 * Where top sessions are shown: one, in its inspector, or several in one move. A choice is only made ready here, with
 * what it comes to, and saved by its button. What is under a session moves with it.
 *
 * Another window may change the grouping meanwhile. What the owner reviewed is never replaced by what is left of it: a
 * place that is no longer offered is asked for again, and a batch one of whose sessions changed is reviewed again.
 */
export function PlaceSessions({
  view,
  shared,
  keys,
  one,
  start,
  droppedSession,
  picked = [],
  saves,
  locked,
  place,
}: {
  view: View;
  shared: boolean;
  /** The sessions that can be moved now. */
  keys: string[];
  one?: boolean;
  /** The place chosen at first (organization.ts placeValue). One that isn't offered is asked for. */
  start: string;
  droppedSession?: string;
  picked?: string[];
  saves: boolean;
  locked: boolean;
  place: (sessions: string[], to: string) => void;
}) {
  const options = [
    { value: "auto", text: "Automatic" },
    { value: "", text: "Unassigned" },
    ...view.projects.flatMap((p) => [
      ...(shared && p.id ? [{ value: placeValue({ kind: "general", project: p.id }), text: placeName(view, { project: p.id }) }] : []),
      ...view.streams
        // A default plan is no workstream, and an archived one is only where a session already is.
        .filter((x) => x.project === p.id && (!shared || (x.id !== defaultStream(x.project) && (!x.archived || (one && x.id === start)))))
        .map((x) => ({ value: x.id, text: placeName(view, { stream: x.id }) })),
    ]),
  ];
  const offered = (to: string) => options.some((o) => o.value === to);
  const first = offered(start) ? start : ASK;
  const factOf = (key: string, to: string | null) =>
    JSON.stringify([shared, view.choiceOf(key), to === "auto" ? view.automaticOf(key) : view.placementOf(key)]);
  const review = (sessions: string[], to: string | null): Reviewed => ({
    to,
    seen: new Map(sessions.map((key) => [key, factOf(key, to)])),
    stale: false,
    dropped: false,
  });
  const [held, hold] = useState(() => (one ? review([], null) : review(picked, offered(start) ? start : null)));
  let now = held;
  if (now.to !== null && !offered(now.to)) now = { ...now, to: null, dropped: true };
  const differs = (key: string) => now.seen.has(key) && (!keys.includes(key) || now.seen.get(key) !== factOf(key, now.to));
  // A batch stays as it was reviewed, and waits. One session's choice is dropped: silently, once it is what was saved.
  if (!now.stale && [...now.seen.keys()].some(differs)) now = one ? { ...review([], null), dropped: now.dropped || now.to !== first } : { ...now, stale: true };
  if (now !== held) hold(now);
  const { stale, dropped } = now;
  const menu = useRef<HTMLSelectElement>(null);
  const to = now.to ?? (one ? first : ASK);
  const chosen = one ? keys : [...now.seen.keys()];
  const select = (sessions: string[]) => hold({ ...review(sessions, now.to), dropped });
  const ready = to !== ASK && (one ? to !== first : chosen.length > 0 && !stale);
  const explicit = to !== ASK && to !== "auto" && `${options.find((o) => o.value === to)?.text}, until you choose Automatic.`;
  const list = (
    <label>
      Display under
      <select
        ref={menu}
        aria-label="Display under"
        disabled={!saves || stale}
        value={to}
        onChange={(e) => hold(one && e.target.value === first ? review([], null) : review(chosen, e.target.value))}
      >
        {to === ASK && <option value={ASK}>Choose a place…</option>}
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.text}
          </option>
        ))}
      </select>
    </label>
  );
  const [reviewing, showReview] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const returning = useRef(false);
  useLayoutEffect(() => {
    if (reviewing) {
      heading.current?.focus();
      heading.current?.scrollIntoView({ block: "start" });
    } else if (returning.current) {
      returning.current = false;
      menu.current?.focus();
    }
  }, [reviewing]);
  if (reviewing && !ready) showReview(false);
  const readOnly = !saves && <small>Grouping is read-only now.</small>;
  if (one)
    return (
      <div className="placing">
        {list}
        {dropped && <small role="alert">This changed elsewhere, so your unsaved choice was dropped. Choose a place again.</small>}
        <small role="status">{!ready ? explained(view, view.placementOf(keys[0])) : explicit ? "Will show under " + explicit : automatic(view, keys[0])}</small>
        {ready && (
          <div className="actions">
            <Action
              primary
              off={locked}
              act={() => {
                menu.current?.focus();
                place(keys, to);
              }}
            >
              Save placement
            </Action>
            <Action
              act={() => {
                menu.current?.focus();
                hold(review([], null));
              }}
            >
              Cancel
            </Action>
          </div>
        )}
        <small>Navigation only. Its subagents move with it. Reviews, access and roles stay unchanged.</small>
        {readOnly}
      </div>
    );
  if (droppedSession) {
    const prior = view.choiceOf(droppedSession);
    const unchanged = to === placeValue(prior);
    return (
      <div className="orgForm">
        <div>
          <SessionName view={view} id={droppedSession} />
        </div>
        <small>Now · {explained(view, view.placementOf(droppedSession))}</small>
        {list}
        {stale || dropped ? (
          <p role="alert">Placement changed. Close this preview and try again.</p>
        ) : (
          <small>
            {prior && !unchanged && "This replaces your saved placement. "}
            {explicit && "This choice stays until you select Automatic. "}Subagents follow. Tasks, reviews, access and roles stay unchanged.
          </small>
        )}
        {readOnly}
        <div className="actions">
          <Action primary off={locked || !saves || !ready || unchanged || dropped} act={() => place(chosen, to)}>
            Move 1 session
          </Action>
        </div>
      </div>
    );
  }
  // A chosen session stays listed when it can't be moved from here any more, until the owner has seen that.
  const rows = [...new Set([...keys, ...chosen])];
  const tails = sessionTails(rows, view.titleOf);
  if (reviewing && ready)
    return (
      <div className="orgForm" data-step="move-review">
        <h3 ref={heading} tabIndex={-1}>
          Review move
        </h3>
        <p>{explicit ? "Display under " + explicit : "Resume automatic placement."}</p>
        <p>Subagents follow their session. Tasks, reviews, access and roles stay unchanged.</p>
        <ul>
          {chosen.map((key) => (
            <li key={key}>
              <div>
                <SessionName view={view} id={key} tail={tails.get(key)} />
                <small>
                  {explained(view, view.placementOf(key))} → {to === "auto" ? automatic(view, key) : options.find((o) => o.value === to)?.text}
                </small>
              </div>
            </li>
          ))}
        </ul>
        {readOnly}
        <div className="actions">
          <Button
            onClick={() => {
              returning.current = true;
              showReview(false);
            }}
          >
            Back
          </Button>
          <Action subject={JSON.stringify([chosen, to])} primary off={locked || !saves} act={() => place(chosen, to)}>
            Move {counted(chosen.length, "session")}
          </Action>
        </div>
      </div>
    );
  return (
    <div className="orgForm">
      <p>Navigation only. Subagents move with their session. Tasks, reviews, access and roles stay unchanged.</p>
      {list}
      {dropped && <p role="alert">The place you chose isn't offered any more. Choose a place again.</p>}
      {explicit && <p>Each chosen session will show under {explicit}</p>}
      {stale && <p role="alert">The sessions you chose changed elsewhere. None is moved until you review them again.</p>}
      {rows.length ? (
        <ul>
          <li>
            <span>
              {chosen.length} of {rows.length} chosen
            </span>
            <label>
              <input type="checkbox" disabled={stale} checked={chosen.length === rows.length} onChange={(e) => select(e.target.checked ? keys : [])} />
              All
            </label>
          </li>
          {rows.map((key) => (
            <li key={key} data-session={key}>
              <div>
                <SessionName view={view} id={key} tail={tails.get(key)} />
                <small>
                  {differs(key) && "Changed since you chose it. "}
                  {to === "auto" ? automatic(view, key) : "Now: " + explained(view, view.placementOf(key))}
                </small>
              </div>
              <label>
                <input
                  type="checkbox"
                  aria-label={"Move " + view.label(key)}
                  disabled={stale}
                  checked={chosen.includes(key)}
                  onChange={(e) => select(e.target.checked ? [...chosen, key] : chosen.filter((k) => k !== key))}
                />
                Move
              </label>
            </li>
          ))}
        </ul>
      ) : (
        <p>No session is left to move here.</p>
      )}
      {readOnly}
      <div className="actions">
        <Action primary off={locked || !ready || !saves} act={() => showReview(true)}>
          Review move
        </Action>
        {/* After the other button, so that a second click never lands on it. */}
        {stale && (
          <Action
            act={() => {
              select(chosen.filter((key) => keys.includes(key)));
              requestAnimationFrame(() => menu.current?.focus());
            }}
          >
            Review again
          </Action>
        )}
      </div>
    </div>
  );
}

// ---- checkouts ----

const INACTIVE: Record<NonNullable<WorkstreamBindingView["reason"]>, string> = {
  archived: "paused while this workstream is archived",
  missing: "the checkout is gone or can't be verified",
  changed: "another checkout was seen at this path",
  reassigned: "it was bound elsewhere since",
};
/** A workstream's bindings as they are now. Those that ended are history. */
export const boundTo = ({ bindings }: WorkstreamsSnapshot, stream: string) => bindings.filter((b) => b.workstream === stream && b.state !== "retired");

export function checkoutRows(snapshot: WorkstreamsSnapshot, stream: WorkstreamView) {
  const bound = boundTo(snapshot, stream.id);
  const suggested = stream.state === "active" ? snapshot.suggestions.filter((s) => s.project === stream.project && !bound.some((b) => b.root === s.root)) : [];
  const inactive = bound.filter((b) => b.state === "inactive").length;
  const active = bound.length - inactive;
  const summary =
    [active && active + " bound", inactive && inactive + " inactive", suggested.length && suggested.length + " suggested"].filter(Boolean).join(" · ") ||
    "None";
  return { bound, suggested, summary };
}

export function Checkouts({
  rows,
  stream,
  locked,
  ask,
}: {
  rows: ReturnType<typeof checkoutRows>;
  stream: WorkstreamView;
  locked: boolean;
  ask: (request: CheckoutRequest) => void;
}) {
  if (!stream.project) return <small>A checkout belongs to a project, and this workstream has none.</small>;
  const { bound, suggested } = rows;
  const labels = folderLabels([...bound, ...suggested].map((row) => row.root));
  const bind = (path: string) => ask({ action: "bind", workstream: stream.id, path });
  return (
    <div className="stream-checkouts">
      {stream.state === "active" && (
        <Button wrap className="checkout-add" variant="quiet" icon={<PlusIcon />} aria-label="Add checkout" disabled={locked} onClick={() => bind("")}>
          Add
        </Button>
      )}
      {!!bound.length && <h3>Bindings · {bound.length}</h3>}
      {bound.map((b) => {
        const root = b.root;
        const { name, parent } = labels.get(root)!;
        return (
          <div key={b.id} data-binding={b.id} data-state={b.state}>
            <Disclosure
              chevron="end"
              summary={
                <>
                  <strong>{name}</strong>
                  {parent && <small>{parent}</small>}
                </>
              }
            >
              <CopyField label="Full path" value={root} />

              <div className="decision-pair">
                <Button
                  size="sm"
                  disabled={locked}
                  aria-label={"Rebind " + b.root}
                  onClick={() => ask({ action: "rebind", binding: b.id, workstream: stream.id })}
                >
                  Rebind
                </Button>
                <Button size="sm" disabled={locked} aria-label={"Unbind " + b.root} onClick={() => ask({ action: "unbind", binding: b.id })}>
                  Unbind
                </Button>
              </div>
            </Disclosure>
            <small>{b.state === "active" ? "Bound · New verified sessions appear here." : "Inactive · " + (b.reason ? INACTIVE[b.reason] : "unknown")}</small>
          </div>
        );
      })}
      <CheckoutFolders suggested={suggested} locked={locked} bind={bind} />
      {!bound.length && !suggested.length && <small>No checkouts bound</small>}
    </div>
  );
}

/** One change to a checkout's binding: previewed by the engine, then confirmed exactly as it was shown. */
export function CheckoutChange({
  close,
  org,
  snapshot,
  view,
  ask,
  locked,
  run,
  move,
}: {
  org: Organization;
  snapshot: WorkstreamsSnapshot;
  view: View;
  ask: CheckoutRequest;
  close: () => void;
  locked: boolean;
  run: Run;
  /** Opens the separate move of earlier matches, with the place offered first. */
  move: (sessions: string[], start: string) => void;
}) {
  const [request, edit] = useState(ask);
  const [previewed, setPreviewed] = useState<CheckoutPreview>();
  const [done, finish] = useState<CheckoutOutcome>();
  const binding = request.action === "bind" ? undefined : snapshot.bindings.findLast((b) => b.id === request.binding);
  const workstream = snapshot.workstreams.find((w) => w.id === (request.action === "unbind" ? binding?.workstream : request.workstream));
  const targets = snapshot.workstreams.filter((w) => w.project === binding?.project && w.state === "active");
  // A preview is of the very request shown, and confirms nothing once the grouping has moved on.
  const preview = previewed?.request === request ? previewed : undefined;
  const current = preview?.revision === snapshot.revision;
  const verb = { bind: "Bind", rebind: "Rebind", unbind: "Unbind" }[request.action];
  const valid = request.action === "bind" ? !!request.path.trim() : request.action === "unbind" || targets.some((w) => w.id === request.workstream);
  async function confirm(shown: CheckoutPreview) {
    try {
      finish(await org.confirmCheckout(shown));
    } finally {
      // Whatever became of it, it isn't sent again without another look.
      setPreviewed(undefined);
    }
  }
  const sessions = (name: "placed" | "affected", title: string, note: string, keys: string[]) => (
    <section data-list={name}>
      <h3>
        {title} · {keys.length}
      </h3>
      <small>{note}</small>
      <ul>
        {keys.map((key) => (
          <li key={key} data-session={key}>
            <div>
              <SessionName view={view} id={key} />
              <small>{explained(view, view.placementOf(key))}</small>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
  if (done) {
    const stay = done.affected.filter((key) => request.action === "unbind" || view.matchOf(key) !== request.workstream);
    const start = placeValue(
      request.action === "unbind" ? { kind: "general", project: binding?.project ?? "" } : { kind: "workstream", workstream: request.workstream },
    );
    return (
      <div className="orgForm" data-step="done">
        <p role="status">
          {!done.changed
            ? "It was so already. Nothing changed."
            : request.action === "unbind"
              ? "Unbound. It places no new session."
              : `${verb === "Bind" ? "Bound" : "Rebound"} to “${workstream?.name}”.`}
          {done.placed === null && " The engine looks for its sessions at its next pass."}
        </p>
        {!!done.placed?.length && sessions("placed", "Placed now", "They had no place of their own.", done.placed)}
        {!!stay.length && (
          <>
            {sessions("affected", "Earlier matches", "They stay where they are until you move them.", stay)}
            <div className="actions">
              <Action primary off={locked} act={() => move(stay, start)}>
                Move them…
              </Action>
            </div>
          </>
        )}
      </div>
    );
  }
  return (
    <form
      className="orgForm checkout-form"
      data-step={preview ? (current ? "ready" : "stale") : "ask"}
      onSubmit={(e) => {
        e.preventDefault();
        if (!locked && valid) void run(async () => setPreviewed(await org.previewCheckout(request)));
      }}
    >
      {request.action === "bind" ? (
        <>
          <div className="ui-topic">
            Checkout folder<InfoHelp label="About checkout folders">Use the checkout’s root folder. The engine checks the path before binding.</InfoHelp>
          </div>
          <TextField
            aria-label="Checkout folder"
            placeholder="Paste the root folder path"
            name="path"
            required
            value={request.path}
            onChange={(e) => edit({ ...request, path: e.target.value })}
          />
          <div className="checkout-destination">
            <small>Workstream</small>
            <strong>{workstream?.name ?? "Unavailable"}</strong>
          </div>
        </>
      ) : (
        <p>
          <code>{binding?.root}</code>
        </p>
      )}
      {request.action === "rebind" && (
        <>
          <p>The checkout is verified again as it is now. Only sessions with no place yet go to the workstream you choose.</p>
          <Select
            label="Workstream"
            name="workstream"
            value={valid ? request.workstream : ""}
            onChange={(e) => edit({ ...request, workstream: e.target.value })}
          >
            {!valid && <option value="">Choose a workstream…</option>}
            {targets.map((w) => (
              <option key={w.id} value={w.id}>
                {w.name}
              </option>
            ))}
          </Select>
        </>
      )}
      {request.action === "unbind" && <p>It will place no new session in “{workstream?.name}”.</p>}
      {preview && (
        <>
          <p role="status">
            {current ? "This is what it does now. Nothing changes until you confirm." : "The shared grouping changed since this preview. Preview it again."}
          </p>
          {request.action !== "unbind" && <p>New verified sessions go to “{workstream?.name}”. Manual placements take precedence.</p>}
          {request.action !== "unbind" &&
            sessions("placed", "New matches", "Sessions in this checkout with no place of their own. They will show in the workstream.", preview.placed)}
          {request.action !== "bind" &&
            sessions(
              "affected",
              "Earlier matches",
              "They stay where they are. You can move them afterwards. Those you placed aren't listed.",
              preview.affected,
            )}
        </>
      )}
      <div className="decision-pair">
        {!preview && (
          <Button disabled={locked} onClick={close}>
            Cancel
          </Button>
        )}
        <Button type="submit" variant={current ? "secondary" : "primary"} disabled={locked || !valid}>
          {preview ? "Preview again" : "Preview"}
        </Button>
        {preview && (
          <Button
            wrap
            variant="primary"
            disabled={locked || !current}
            subject={JSON.stringify([preview.request, preview.revision])}
            onClick={() => void run(() => confirm(preview))}
          >
            {verb} checkout
          </Button>
        )}
      </div>
    </form>
  );
}
