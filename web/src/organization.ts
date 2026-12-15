// Which grouping the Workbench shows and where a change to it is saved, and the import of this browser's own grouping
// into the engine's (docs/workbench-workstreams-and-board-transition.md, "Bring over a browser's placements").
//
// The engine's organization (src/workstreams.ts) is the one every window and paired browser shares. A browser may
// still hold a grouping it kept for itself. That text is never changed, cleared or sent by this module on its own: it
// stays as a recovery copy. Until the owner imports it or chooses the shared grouping, the page shows it read-only.
// From then on the browser follows the engine for good: a failure makes the page read-only, and never writable
// locally again. Only a browser that never followed an engine, with an engine confirmed (404) to have no such route,
// keeps saving for itself as before. Plain data and injected storage, no React, tested from Node.
import {
  type SessionTarget,
  type TaskPlacementSubject,
  type WorkstreamAction,
  type WorkstreamImportDecisions,
  type WorkstreamImportEntry,
  type WorkstreamImportView,
  type WorkstreamRequest,
  WORKSTREAMS_SCHEMA,
  type WorkstreamsChange,
  type WorkstreamsSnapshot,
} from "../../src/api-types.ts";
import { BROWSER_GROUPING, type GroupName, groupKey, readBrowserGrouping } from "../../src/browser-grouping.ts";
import { ApiReadError, ApiWriteError } from "./api.ts";
import type { Layout } from "./workspace.ts";

/** Set once this browser follows the engine's grouping, by an act of the owner's only. Whatever it holds, it counts. */
export const FOLLOWS_ENGINE = "agent-connector.workspace.source";

/** The page's own storage, reached anew at each use: a browser that blocks it throws as soon as it is named. */
export const pageStorage: Pick<Storage, "getItem" | "setItem"> = {
  getItem: (key) => localStorage.getItem(key),
  setItem: (key, value) => localStorage.setItem(key, value),
};

export interface GroupingApi {
  read(signal?: AbortSignal): Promise<unknown>;
  write(action: WorkstreamAction): Promise<WorkstreamsChange>;
}

/** Why the engine's grouping couldn't be read last time. `missing`: the engine has no such route, confirmed by a 404. */
export type Problem = "missing" | "denied" | "incompatible" | "unavailable";

type Confirmation = { action: "import"; source: string; decisions: WorkstreamImportDecisions; expectedRevision: number; fingerprint: string };
export type GroupUse = { use: "skip" } | { use: "workstream"; workstream: string } | { use: "create"; as: string };

export interface GroupingImport {
  /** The browser's text exactly as the view was made from it. */
  source: string;
  decisions: WorkstreamImportDecisions;
  /**
   * `changed`: a new preview is needed before anything can be imported. `unknown`: the import was sent and its answer
   * was lost, so it may be recorded; only that very request is sent again. `done`: `view` is what is recorded.
   */
  step: "reading" | "changed" | "ready" | "applying" | "unknown" | "done";
  view: WorkstreamImportView | null;
  /** The organization's revision the view is of. */
  revision: number | null;
  /** The one request that confirms the view. */
  confirm: Confirmation | null;
  message: string | null;
}

export interface GroupingState {
  /** This browser's own grouping, exactly as stored when it was last read. */
  raw: string | null;
  /** The last look at this browser's storage failed, so `raw` and `follows` may not be what it holds now. */
  unread: boolean;
  /** Whether this browser follows the engine's grouping. */
  follows: boolean;
  /** False when that couldn't be stored: a reload asks again. */
  remembered: boolean;
  snapshot: WorkstreamsSnapshot | null;
  problem: Problem | null;
  busy: boolean;
  draft: GroupingImport | null;
}

const READ_ONLY = "The grouping can't be changed now, so this wasn't saved.";
const NO_ANSWER = "The engine didn't answer, so this may or may not be saved. Check the grouping before trying again.";
const STALE = "The shared grouping changed in another window, so this wasn't saved. It is up to date now: check it and try again.";
const NO_PREVIEW = "The engine gave no preview this page can read. Nothing was changed. Try again.";
const OLD_PREVIEW = "The shared grouping changed since this preview, so nothing was changed. Preview it again.";
const UNREAD = "This browser's storage can't be read now. Allow this site to store data in the browser, or reload the page, then try again.";

// What the engine answers is checked as far as the page reads it. One bad row makes the whole answer unreadable: a
// grouping with a row left out would look like one the owner made.
type Row = Record<string, unknown>;
const isRow = (value: unknown): value is Row => !!value && typeof value === "object" && !Array.isArray(value);
const areRows = (value: unknown, valid: (row: Row) => boolean) => Array.isArray(value) && value.every((row) => isRow(row) && valid(row));
const isText = (...values: unknown[]) => values.every((v) => typeof v === "string");
const isTextOrNull = (...values: unknown[]) => values.every((v) => v === null || typeof v === "string");
const isTarget = (t: unknown): t is SessionTarget =>
  isRow(t) && (t.kind === "unassigned" || (t.kind === "general" && isText(t.project)) || (t.kind === "workstream" && isText(t.workstream)));
const isGroup = (g: unknown) => isRow(g) && isText(g.project, g.name);

function isSnapshot(value: unknown): value is WorkstreamsSnapshot {
  if (!isRow(value) || value.schema !== WORKSTREAMS_SCHEMA || !Number.isSafeInteger(value.revision)) return false;
  const listed = new Set<unknown>();
  const workstream = (w: Row) => {
    listed.add(w.id);
    return isText(w.id, w.project, w.name) && (w.state === "active" || w.state === "archived");
  };
  return (
    areRows(value.workstreams, workstream) &&
    // Every workstream is listed, archived ones included. What is placed in another would be shown nowhere.
    areRows(
      value.tasks,
      (t) => isText(t.project, t.task, t.milestone) && Number.isSafeInteger(t.createdAt) && typeof t.applies === "boolean" && listed.has(t.workstream),
    ) &&
    areRows(
      value.sessions,
      ({ session, applies, target }) =>
        isText(session) && typeof applies === "boolean" && isTarget(target) && (target.kind !== "workstream" || listed.has(target.workstream)),
    ) &&
    areRows(value.matches, (m) => isText(m.session) && typeof m.applies === "boolean" && listed.has(m.workstream)) &&
    areRows(
      value.bindings,
      (b) => isText(b.id, b.root) && ["active", "inactive", "retired"].includes(b.state as string) && isTextOrNull(b.reason) && listed.has(b.workstream),
    ) &&
    areRows(value.suggestions, (s) => isText(s.root, s.project))
  );
}

function isImport(value: unknown): value is WorkstreamImportView {
  if (!isRow(value) || (value.at !== null && !Number.isSafeInteger(value.at))) return false;
  const group = (g: Row) =>
    isGroup(g) &&
    isText(g.outcome) &&
    isTextOrNull(g.reason, g.workstream) &&
    (g.preview === undefined || (isRow(g.preview) && isText(g.preview.status) && isTextOrNull(g.preview.existing, g.preview.sameName, g.preview.as)));
  const entry = (e: Row) => {
    if (!isText(e.outcome) || !isTextOrNull(e.reason, e.workstream) || (e.preview !== undefined && !isRow(e.preview))) return false;
    const engine = isRow(e.preview) ? e.preview.engine : null;
    if (e.kind === "session") return isText(e.session) && (e.group === null || isGroup(e.group)) && (engine === null || isTarget(engine));
    return (
      e.kind === "task" &&
      isText(e.project, e.id, e.milestone) &&
      Number.isSafeInteger(e.createdAt) &&
      isGroup(e.group) &&
      (engine === null || (isRow(engine) && isTextOrNull(engine.workstream) && isText(engine.milestone)))
    );
  };
  return areRows(value.groups, group) && areRows(value.entries, entry) && areRows(value.problems, (p) => isText(p.kind, p.key, p.reason));
}

/** The engine answered no. Anything else says nothing about what it did. */
export const refused = (error: unknown): error is ApiWriteError => error instanceof ApiWriteError && error.status < 500 && error.status !== 408;
const sentence = (error: unknown) => {
  if (!refused(error)) return NO_ANSWER;
  return error.code === "stale" ? STALE : error.code ? error.message : "The engine refused this: " + error.message;
};

// ---- managing workstreams ----

/** A change to a checkout's binding, as the owner asks for it. */
export type CheckoutRequest =
  | { action: "bind"; workstream: string; path: string }
  | { action: "rebind"; binding: string; workstream: string }
  | { action: "unbind"; binding: string };

/** What a preview answered, with exactly what confirms it: its request, the revision it is of and its fingerprint. */
export interface CheckoutPreview {
  request: CheckoutRequest;
  revision: number;
  /** Null for an unbind, which the revision alone confirms. */
  fingerprint: string | null;
  /** Top sessions shown through the binding's earlier matches. They stay where they are. */
  affected: string[];
  /** Top sessions with no choice and no match that the binding places. */
  placed: string[];
}
export interface CheckoutOutcome {
  changed: boolean;
  affected: string[];
  /** Null: the engine hasn't looked yet, and does at its next pass. */
  placed: string[] | null;
}
const areKeys = (value: unknown): value is string[] => Array.isArray(value) && value.every((key) => typeof key === "string");

const GENERAL = "general:";
/** A session's place as the value of a list of places: "auto" when the owner chose none, "" for Unassigned. */
export const placeValue = (choice: SessionTarget | undefined) =>
  !choice ? "auto" : choice.kind === "workstream" ? choice.workstream : choice.kind === "general" ? GENERAL + choice.project : "";
export function placeTarget(value: string): SessionTarget | { kind: "automatic" } {
  if (value === "auto") return { kind: "automatic" };
  if (value === "") return { kind: "unassigned" };
  return value.startsWith(GENERAL) ? { kind: "general", project: value.slice(GENERAL.length) } : { kind: "workstream", workstream: value };
}

/**
 * A project's whole order with one workstream moved past its neighbour among those listed with it (`beside`), or null
 * at the end of that list. It names every active workstream of the project, as the engine asks, in the engine's order.
 */
export function reordered({ workstreams }: WorkstreamsSnapshot, id: string, by: -1 | 1, beside: (id: string) => boolean): string[] | null {
  const project = workstreams.find((w) => w.id === id)?.project;
  const order = workstreams.filter((w) => w.project === project && w.state === "active").map((w) => w.id);
  const listed = order.filter((x) => x === id || beside(x));
  const neighbour = listed[listed.indexOf(id) + by];
  if (!listed.includes(id) || neighbour === undefined) return null;
  return insertBeside(order, id, neighbour, by > 0);
}

/** Both arrow steps and pointer drops send a complete active project order. */
export function insertBeside(order: string[], id: string, target: string, after: boolean) {
  if (id === target || !order.includes(id) || !order.includes(target)) return null;
  const rest = order.filter((x) => x !== id);
  const index = rest.indexOf(target) + Number(after);
  if (index === order.indexOf(id)) return null;
  rest.splice(index, 0, id);
  return rest;
}

/**
 * Whether a bare landing page has nothing to show in the Workbench: no task, no open operation and no workstream, empty
 * and archived ones included. Null until the engine's grouping and its operations (null: not answered yet) were read,
 * or won't be waited for any longer.
 */
export const nothingToShow = (
  tasks: number,
  { snapshot, problem }: Pick<GroupingState, "snapshot" | "problem">,
  waited: boolean,
  operations: number | null = 0,
) => (tasks || operations || snapshot?.workstreams.length ? false : waited || ((snapshot || problem) && operations !== null) ? true : null);

/** Whether a browser's text says anything: one that can't be read does, and is never taken for an empty one. */
export function hasGrouping(raw: string | null): boolean {
  if (raw === null) return false;
  const read = readBrowserGrouping(raw);
  return !read.ok || read.grouping.tasks.length + read.grouping.sessions.length + read.grouping.problems.length > 0;
}

/** A browser's text as the page shows it. `intact`: writing the layout back would lose nothing of the text. */
export function localLayout(raw: string | null): { layout: Layout; intact: boolean } {
  const layout: Layout = { tasks: {}, sessions: {} };
  if (raw === null) return { layout, intact: true };
  const read = readBrowserGrouping(raw);
  try {
    const data = JSON.parse(raw);
    const section = (value: unknown) => !!value && typeof value === "object" && !Array.isArray(value);
    if (
      section(data?.tasks) &&
      section(data.sessions) &&
      !("schema" in data) && // what tells the engine's grouping from a browser's (workspace.ts)
      Object.values(data.sessions).every((v) => typeof v === "string") &&
      Object.values(data.tasks).every((v: any) => typeof v?.stream === "string" && typeof v?.milestone === "string")
    )
      return { layout: data, intact: read.ok ? read.grouping.problems.every((p) => p.reason !== "repeated") : read.reason === "too-large" };
  } catch {}
  // What can be read is shown, and the text is left for the owner to correct.
  if (read.ok) {
    for (const t of read.grouping.tasks) layout.tasks[t.key] = { stream: t.group.name, milestone: t.milestone };
    for (const s of read.grouping.sessions) layout.sessions[s.session] = s.group ? groupKey(s.group) : "";
  }
  return { layout, intact: false };
}

export interface Arrangement {
  layout: Layout | WorkstreamsSnapshot;
  /** Where a change is saved. Null: nowhere now, the page only shows. */
  saves: "engine" | "browser" | null;
  /** The owner has yet to choose between this browser's grouping and the shared one. */
  pending: boolean;
  /** Whether this browser holds a grouping that could be imported now. */
  importable: boolean;
  notice: string | null;
}

const PROBLEMS: Record<Problem, string> = {
  missing: "This engine doesn't keep a shared grouping. Restart or update Agent Connector.",
  denied: "The engine refused access to the shared grouping.",
  incompatible: "This page can't read the engine's shared grouping. Reload the page or update Agent Connector.",
  unavailable: "The shared grouping couldn't be read.",
};

export function arrange({ raw, unread, follows, remembered, snapshot, problem }: GroupingState): Arrangement {
  const own = hasGrouping(raw);
  const state = { pending: false, importable: own && !!snapshot && !problem, notice: null, saves: null };
  if (snapshot && !problem && (follows || (!own && !unread)))
    return {
      ...state,
      layout: snapshot,
      saves: "engine",
      notice: remembered ? null : "This browser couldn't store that it uses the shared grouping. It will ask again after a reload.",
    };
  const { layout, intact } = localLayout(raw);
  if (follows) {
    const shown = snapshot ? "It is shown as it was last read" : "Tasks are shown in their default plans";
    return { ...state, layout: snapshot ?? { tasks: {}, sessions: {} }, notice: problem && `${PROBLEMS[problem]} ${shown}, and can't be changed now.` };
  }
  // Whether this browser has a grouping of its own, or follows the engine, isn't known: nothing is taken for granted.
  if (unread)
    return {
      ...state,
      layout: own || !snapshot ? layout : snapshot,
      pending: !!snapshot && !problem,
      notice: `${problem ? PROBLEMS[problem] + " " : ""}${UNREAD} Until then the grouping is read-only${snapshot && !problem ? ", unless you use the shared one" : ""}.`,
    };
  if (problem === "missing")
    return { ...state, layout, saves: "browser", notice: "This engine doesn't keep a shared grouping yet. Grouping is saved in this browser only." };
  if (problem)
    return {
      ...state,
      layout,
      notice: `${PROBLEMS[problem]} ${own ? "This browser's own grouping is shown" : "Tasks are shown in their default plans"}, and can't be changed now.`,
    };
  if (!snapshot) return { ...state, layout };
  return {
    ...state,
    layout,
    pending: true,
    notice: intact
      ? "This browser has its own grouping, shown here read-only. Import it into the shared grouping, or use the shared one. This browser's copy is kept either way."
      : "Some of the grouping saved in this browser can't be read. It was left as it is. What can be read is shown, read-only, until you import it or use the shared grouping.",
  };
}

/** A task's or a session's key in a decision. One is JSON text and the other never is. */
export const entryKey = (e: { kind: "task"; project: string | null; id: string; createdAt: number } | { kind: "session"; session: string }) =>
  e.kind === "task" ? JSON.stringify([e.project || null, e.id, e.createdAt]) : e.session;
export const decisionOn = ({ tasks = [], sessions = [] }: WorkstreamImportDecisions, e: WorkstreamImportEntry) =>
  (e.kind === "task" ? tasks.find((t) => entryKey({ ...t, kind: "task" }) === entryKey(e)) : sessions.find((s) => s.session === e.session))?.use;

const namedGroup = (g: { project: string | null; name: string }) => groupKey({ project: g.project ?? "", name: g.name });
const replaces = ({ tasks = [], sessions = [] }: WorkstreamImportDecisions) => [...tasks, ...sessions].some((e) => e.use === "replace");
/** The decisions without the confirmations to replace that `gone` picks, by entry key. */
const unconfirmed = (d: WorkstreamImportDecisions, gone: (key: string) => boolean = () => true): WorkstreamImportDecisions => ({
  ...d,
  tasks: d.tasks?.filter((t) => t.use !== "replace" || !gone(entryKey({ ...t, kind: "task" }))) ?? [],
  sessions: d.sessions?.filter((s) => s.use !== "replace" || !gone(s.session)) ?? [],
});

const CHOOSE_AGAIN = "Something changed or couldn't be read since the last preview, so choose again what to replace.";
/**
 * Whether what `now` would replace isn't what `shown` said of it. The revision doesn't tell: a task that is edited or
 * leaves its project, or a session that becomes another's, takes none.
 */
function replacesOther(shown: WorkstreamImportView | null, now: WorkstreamImportView): boolean {
  const facts = (e: WorkstreamImportEntry) => JSON.stringify([e.reason, e.preview]);
  const before = new Map(shown?.entries.map((e) => [entryKey(e), facts(e)]));
  return now.entries.some((e) => e.outcome === "placed" && e.reason !== null && before.get(entryKey(e)) !== facts(e));
}

const blocked = (problem: Problem) => PROBLEMS[problem] + " Nothing can be imported until it can be read. Choose Update preview to try again.";
/** Why a preview can't be imported now, though nothing was decided since. An import already sent isn't concerned. */
export function outdated({ draft, raw, unread, snapshot, problem }: Pick<GroupingState, "draft" | "raw" | "unread" | "snapshot" | "problem">): string | null {
  if (!draft?.view || (draft.step !== "ready" && draft.step !== "changed")) return null;
  if (unread) return UNREAD + " Nothing was imported.";
  if (problem) return blocked(problem);
  if (raw !== draft.source) return "This browser's grouping changed since this preview, perhaps in another window. Update the preview.";
  if (snapshot?.revision !== draft.revision) return "The shared grouping changed since this preview. Update the preview.";
  return null;
}
/** Whether the preview shown can be imported now: what enables the button, and what its click is held to. */
export const confirmable = (state: GroupingState) => state.draft?.step === "ready" && !!state.draft.confirm && !outdated(state);

export class Organization {
  private readonly storage: Pick<Storage, "getItem" | "setItem">;
  private readonly api: GroupingApi;
  private readonly listeners = new Set<() => void>();
  /** Answers to writes so far: a read that began before one may be older than it. */
  private answers = 0;
  /** Confirmations to replace stopped holding (`sync`), and no preview made since has asked for them again. */
  private lapsed = false;
  private state: GroupingState = { raw: null, unread: false, follows: false, remembered: true, snapshot: null, problem: null, busy: false, draft: null };

  constructor(storage: Pick<Storage, "getItem" | "setItem">, api: GroupingApi) {
    this.storage = storage;
    this.api = api;
    this.sync();
  }

  readonly get = () => this.state;
  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  private set(change: Partial<GroupingState>) {
    this.state = { ...this.state, ...change };
    for (const listener of this.listeners) listener();
  }

  /**
   * Reads this browser's storage again: another window may have changed it. It writes nothing. When it can't be read,
   * what was last read stays shown and `unread` says so: nothing is imported or saved from it.
   *
   * What the owner confirmed to replace holds only while the text is found as it was previewed. Once it is absent,
   * different or unreadable that is over, even if the same text is back later.
   */
  sync() {
    const before = this.state;
    let { raw, follows } = before;
    let unread = false;
    try {
      const text = this.storage.getItem(BROWSER_GROUPING);
      follows ||= this.storage.getItem(FOLLOWS_ENGINE) !== null;
      raw = text;
    } catch {
      unread = true;
    }
    if (raw !== before.raw || follows !== before.follows || unread !== before.unread) this.set({ raw, follows, unread });
    const { draft } = before;
    // As it was found before counts too: a replacement may have been chosen while the text was already another one.
    if (!draft || !replaces(draft.decisions) || [before, this.state].every((s) => !s.unread && s.raw === draft.source)) return;
    this.lapsed = true;
    // A preview on its way, or an import already sent, is left as it is: what it is answered takes this into account.
    if (draft.step === "ready" || draft.step === "changed")
      this.update({ decisions: unconfirmed(draft.decisions), step: "changed", confirm: null, message: CHOOSE_AGAIN });
  }

  /** Reads both groupings again. It never fails: what went wrong is part of the state. */
  async refresh(signal?: AbortSignal) {
    this.sync();
    const before = this.answers;
    try {
      const value = await this.api.read(signal);
      if (signal?.aborted) return;
      if (!isSnapshot(value)) this.set({ problem: "incompatible" });
      else if (before === this.answers || value.revision >= (this.state.snapshot?.revision ?? 0)) this.receive(value);
    } catch (error) {
      if (signal?.aborted) return;
      const status = error instanceof ApiReadError ? error.status : 0;
      this.set({ problem: status === 404 ? "missing" : status === 401 || status === 403 ? "denied" : "unavailable" });
    }
  }

  private receive(snapshot: WorkstreamsSnapshot) {
    // With nothing of its own to choose against, this page follows the engine. Nothing is stored for that: only an act
    // of the owner's is. Storage that can't be read isn't nothing.
    const { follows, unread, raw } = this.state;
    this.set({ snapshot, problem: null, follows: follows || (!unread && !hasGrouping(raw)) });
  }

  private async send(action: WorkstreamAction): Promise<WorkstreamsChange> {
    const take = (snapshot: unknown) => {
      if (!isSnapshot(snapshot)) return false;
      this.answers++;
      if (snapshot.revision >= (this.state.snapshot?.revision ?? 0)) this.receive(snapshot);
      return true;
    };
    try {
      const answer = await this.api.write(action);
      if (!take(answer?.snapshot)) throw new Error("The engine's answer was cut short.");
      return answer;
    } catch (error) {
      if (error instanceof ApiWriteError) take(error.snapshot);
      throw error;
    }
  }

  private follow() {
    let remembered = true;
    try {
      if (this.storage.getItem(FOLLOWS_ENGINE) === null) this.storage.setItem(FOLLOWS_ENGINE, "engine");
    } catch {
      remembered = false;
    }
    this.set({ follows: true, remembered });
  }

  /** The owner's choice to use the shared grouping without importing this browser's. */
  chooseShared() {
    if (this.state.snapshot && !this.state.problem) this.follow();
  }

  /** Saves this browser's own grouping, where it still keeps one (an engine with no shared grouping). */
  saveLocal(change: (layout: Layout) => Layout) {
    this.sync();
    const { unread, follows } = this.state;
    if (unread && !follows) throw new Error(UNREAD + " Nothing was saved.");
    if (arrange(this.state).saves !== "browser") throw new Error(READ_ONLY);
    const { layout, intact } = localLayout(this.state.raw);
    if (!intact) throw new Error("Some of the grouping saved in this browser can't be read, so it was left as it is. Nothing was saved.");
    try {
      this.storage.setItem(BROWSER_GROUPING, JSON.stringify(change(layout)));
    } catch {
      throw new Error("Could not save display preferences.");
    }
    this.sync();
  }

  /**
   * One change to the shared grouping, against the revision shown, or against `revision`: the one an earlier step of
   * the same act was answered with. A preview is asked for the same way and changes nothing, here either. It fails with
   * words for the owner.
   */
  async change(request: WorkstreamRequest, revision?: number): Promise<WorkstreamsChange> {
    const { snapshot, busy } = this.state;
    if (!snapshot || arrange(this.state).saves !== "engine") throw new Error(READ_ONLY);
    if (busy) throw new Error("Another change is being saved. Try again in a moment.");
    const preview = "preview" in request;
    this.set({ busy: true });
    try {
      const answer = await this.send({ ...request, expectedRevision: revision ?? snapshot.revision } as WorkstreamAction);
      if (!preview) this.follow();
      return answer;
    } catch (error) {
      throw new Error(preview && !refused(error) ? NO_PREVIEW : sentence(error));
    } finally {
      this.set({ busy: false });
    }
  }

  /** Asks what a change to a checkout's binding would do. Nothing is written, here or in the engine. */
  async previewCheckout(request: CheckoutRequest): Promise<CheckoutPreview> {
    const revision = this.state.snapshot?.revision ?? 0;
    const { preview, fingerprint = null, affected = [], placed = [] } = await this.change({ ...request, preview: true }, revision);
    const confirms = request.action === "unbind" ? fingerprint === null : typeof fingerprint === "string";
    if (preview !== true || !confirms || !areKeys(affected) || !areKeys(placed)) throw new Error(NO_PREVIEW);
    return { request, revision, fingerprint, affected, placed };
  }

  /** Makes exactly the change a preview showed, against the revision it was of. Nothing is sent once that one has passed. */
  async confirmCheckout({ request, revision, fingerprint }: CheckoutPreview): Promise<CheckoutOutcome> {
    if (this.state.snapshot?.revision !== revision) throw new Error(OLD_PREVIEW);
    const { changed, affected, placed } = await this.change({ ...request, ...(fingerprint !== null && { fingerprint }) } as WorkstreamRequest, revision);
    const looked = request.action === "unbind" || !changed ? [] : null;
    return { changed, affected: areKeys(affected) ? affected : [], placed: areKeys(placed) ? placed : looked };
  }

  /**
   * Places one task in a workstream, in one made for it (`create`), or back in the default plan (null). A name that is
   * taken is never read as the workstream that has it. Answers the workstream's id.
   *
   * Into a new workstream it is two writes. The second holds only at the revision the first one left: the page may have
   * read a newer one meanwhile, with a placement of this very task that the owner hasn't seen here. Then the task stays
   * where it is, and the owner is told that the workstream was made.
   *
   * It is against the revision shown, or against `expected`: the one the owner decided on, when that may be older.
   */
  async placeTask(task: TaskPlacementSubject, to: { workstream: string | null; create: string; milestone: string }, expected?: number): Promise<string | null> {
    let { workstream } = to;
    let revision = expected;
    if (to.create) {
      const held = (this.state.snapshot?.workstreams ?? []).filter((w) => w.project === (task.project ?? "") && w.name === to.create);
      if (held.some((w) => w.state === "active")) throw new Error(`“${to.create}” exists already. Choose it from the list, or type another name.`);
      if (held.length) throw new Error(`An archived workstream is named “${to.create}”. Type another name.`);
      const made = await this.change({ action: "create", project: task.project, name: to.create }, revision);
      if (typeof made.workstream !== "string" || !made.workstream) throw new Error(NO_ANSWER);
      workstream = made.workstream;
      revision = made.snapshot.revision;
    }
    try {
      await this.change({ action: "place-tasks", tasks: [task], workstream, ...(workstream && to.milestone ? { milestone: to.milestone } : {}) }, revision);
    } catch (error) {
      if (!to.create) throw error;
      throw new Error(`“${to.create}” was made, but moving the task into it wasn't confirmed. ${(error as Error).message}`);
    }
    return workstream;
  }

  // ---- importing this browser's grouping ----

  private update(change: Partial<GroupingImport>) {
    if (this.state.draft) this.set({ draft: { ...this.state.draft, ...change } });
  }

  /**
   * Reads this browser's grouping and asks the engine what importing it would do. Called only as the owner asks: this
   * is the only place the text is sent from, besides the confirmation of what is answered here. Nothing is written.
   */
  async preview() {
    // The shared grouping couldn't be read last time: asking again here is how the owner tries again.
    if (this.state.draft && this.state.problem) {
      await this.refresh();
      if (!this.state.draft) return; // closed meanwhile
    }
    const step = this.state.draft?.step;
    if (step === "reading" || step === "applying" || step === "unknown") return;
    this.sync();
    const { raw, unread, snapshot, problem, draft: shown } = this.state;
    const before = shown?.step === "done" ? null : shown;
    if (!before) this.lapsed = false;
    const read = readBrowserGrouping(raw);
    let decisions = before?.decisions ?? {};
    // What is confirmed to be replaced now was confirmed since the others lapsed.
    let message = this.lapsed && !replaces(decisions) ? CHOOSE_AGAIN : null;
    // Until there is a new view, the one before stays, with the text and the revision it was made from.
    const draft = (change: Partial<GroupingImport>): GroupingImport => ({
      source: before?.view ? before.source : (raw ?? ""),
      decisions,
      step: "changed",
      view: before?.view ?? null,
      revision: before?.revision ?? null,
      confirm: null,
      message,
      ...change,
    });
    if (unread) return this.set({ draft: draft({ message: UNREAD + " Nothing was sent." }) });
    if (!read.ok || raw === null)
      return this.set({ draft: draft({ source: raw ?? "", view: null, message: `${read.ok ? "" : read.message} Nothing was sent.` }) });
    if (problem) return this.set({ draft: draft({ message: blocked(problem) }) });
    if (!snapshot) return this.set({ draft: draft({ message: "The shared grouping wasn't read yet. Nothing was sent. Try again." }) });
    const unnamed = decisions.groups?.find((g) => g.use === "create" && !g.as.trim());
    if (unnamed) return this.set({ draft: draft({ message: `Type a name for the new workstream of “${unnamed.name}”.` }) });

    // A decision on what the text no longer says is dropped. One to replace holds only for the placement it was made on.
    const held = new Set([...read.grouping.groups.map(groupKey), ...read.grouping.tasks.map((t) => t.key), ...read.grouping.sessions.map((s) => s.session)]);
    decisions = {
      groups: decisions.groups?.filter((g) => held.has(namedGroup(g))) ?? [],
      tasks: decisions.tasks?.filter((t) => held.has(entryKey({ ...t, kind: "task" }))) ?? [],
      sessions: decisions.sessions?.filter((s) => held.has(s.session)) ?? [],
    };
    const again = () => {
      if (!replaces(decisions)) return;
      decisions = unconfirmed(decisions);
      message = CHOOSE_AGAIN;
    };
    if (before?.view && before.revision !== snapshot.revision) again();

    const reading = draft({ step: "reading", message: null });
    this.lapsed = false;
    this.set({ draft: reading });
    /** Closed since, even if another preview was opened: what is answered here belongs to nothing that is shown. */
    const dropped = () => this.state.draft !== reading;
    for (let first = true; ; first = false) {
      let current: GroupingImport;
      const asked = { action: "import" as const, source: raw, decisions, expectedRevision: this.state.snapshot?.revision ?? snapshot.revision };
      try {
        const answer = await this.send({ ...asked, preview: true });
        if (!isImport(answer.import) || typeof answer.fingerprint !== "string") throw new Error("The engine's answer was cut short.");
        // It would replace what the owner didn't confirm as it is now. It is made again with nothing to replace.
        if (!dropped() && replaces(decisions) && (this.lapsed || replacesOther(before?.view ?? null, answer.import))) {
          again();
          continue;
        }
        const confirm = { ...asked, fingerprint: answer.fingerprint };
        current = draft({ step: "ready", source: raw, view: answer.import, revision: asked.expectedRevision, confirm });
      } catch (error) {
        // The organization moved on since this window read it. A preview writes nothing, so it is simply made again.
        if (first && refused(error) && error.code === "stale" && !dropped()) {
          again();
          continue;
        }
        if (this.lapsed) again();
        current = draft({ message: refused(error) ? sentence(error) : "The engine gave no answer this page can read. Nothing was imported. Try again." });
      }
      if (dropped()) return;
      // A failure is said first. The next preview that works says what is to be chosen again.
      this.lapsed = current.step !== "ready" && message !== null;
      this.set({ draft: current });
      return;
    }
  }

  private decide(change: (decisions: WorkstreamImportDecisions, view: WorkstreamImportView) => WorkstreamImportDecisions) {
    const { draft } = this.state;
    if (!draft?.view || (draft.step !== "ready" && draft.step !== "changed")) return;
    this.update({ decisions: change(draft.decisions, draft.view), step: "changed", confirm: null, message: null });
  }

  /** Where a group goes. Null: the engine's default. What was to be replaced for another target is asked again. */
  decideGroup(group: GroupName, use: GroupUse | null) {
    const key = groupKey(group);
    this.decide((d, view) => {
      const inside = new Set(view.entries.filter((e) => e.group && groupKey(e.group) === key).map(entryKey));
      const others = d.groups?.filter((g) => namedGroup(g) !== key) ?? [];
      const named = { project: group.project || null, name: group.name };
      return { ...unconfirmed(d, (entry) => inside.has(entry)), groups: use ? [...others, { ...named, ...use }] : others };
    });
  }

  decideEntry(entry: WorkstreamImportEntry, use: "keep" | "replace" | null) {
    const key = entryKey(entry);
    this.decide((d) => {
      if (entry.kind === "session")
        return { ...d, sessions: [...(d.sessions?.filter((s) => s.session !== key) ?? []), ...(use ? [{ session: entry.session, use }] : [])] };
      const named = { project: entry.project || null, id: entry.id, createdAt: entry.createdAt };
      return { ...d, tasks: [...(d.tasks?.filter((t) => entryKey({ ...t, kind: "task" }) !== key) ?? []), ...(use ? [{ ...named, use }] : [])] };
    });
  }

  /**
   * Imports exactly what the preview shows, once: a second call while it runs, or after it, does nothing. It is refused
   * unless this browser's text can be read now and is still the one previewed, and the shared grouping could be read.
   */
  async apply() {
    if (this.state.draft?.step !== "ready") return;
    this.sync();
    const message = outdated(this.state);
    if (message) return this.update({ step: "changed", confirm: null, message });
    // Read only now: looking at the storage may have taken the confirmation away.
    const request = this.state.draft?.confirm;
    if (request && confirmable(this.state)) await this.confirm(request, false);
  }

  /**
   * Sends an import whose answer was lost again, exactly: the engine answers what it recorded, and makes nothing twice.
   * It asks about what was sent, so what this browser's storage holds now, or whether it or the shared grouping can be
   * read, doesn't matter.
   */
  async retry() {
    const { draft } = this.state;
    if (draft?.step === "unknown" && draft.confirm) await this.confirm(draft.confirm, true);
  }

  private async confirm(request: Confirmation, again: boolean) {
    this.update({ step: "applying", message: null });
    try {
      const answer = await this.send(request);
      if (!isImport(answer.import) || answer.import.at === null) throw new Error("The engine's answer was cut short.");
      this.follow();
      this.sync();
      const { raw, unread } = this.state;
      const message = unread
        ? "This browser's storage can't be read now, so whether its grouping changed since isn't known."
        : raw === request.source
          ? null
          : "This browser's grouping changed since. What changed isn't imported: preview it again to add it.";
      this.update({ step: "done", view: answer.import, confirm: null, message });
    } catch (error) {
      // The engine looks for a recorded import before it refuses one, so its own refusal settles a repeat as well. A
      // refusal from anywhere before that (signed out, another engine) says nothing about the first attempt.
      if (refused(error) && (error.code || !again))
        this.update({
          step: "changed",
          confirm: null,
          ...(this.lapsed && { decisions: unconfirmed(request.decisions) }),
          message: "Nothing was imported. " + (error.code === "stale" ? "The shared grouping changed since the preview." : sentence(error)),
        });
      else this.update({ step: "unknown" });
    }
  }

  /** Ends the import's view. One that is running, or whose outcome isn't known, is kept. */
  close() {
    const step = this.state.draft?.step;
    if (step && step !== "applying" && step !== "unknown") this.set({ draft: null });
  }
}
