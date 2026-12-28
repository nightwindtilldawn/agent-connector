// Session organization (docs/adr/0008-session-organization.md): agents say what a session is for, and Agent Connector
// decides what happens with it. For display only: nothing that decides access, work, messages or money imports this
// module, and it starts no turn, sends no message and reads no conversation.
//
// It keeps no copy of what other modules own. A project's sessions, their tasks, reviews and roles, the owner's
// placements and the verified checkouts are read from the ledger at each answer; what is stored here is the automatic
// place of a session, what was said of its purpose, and which workstreams organization made. Every write is decided
// inside one transaction from the ledger as it is then (`settle`). The owner's choice and a checkout match end an
// automatic place in storage (migration 45).
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { basename } from "node:path";
import {
  ORGANIZATION_SCHEMA,
  TEAM_LIMITS,
  WORKSTREAM_NAME_LIMIT,
  type BoardColumn,
  type AutomaticPlace,
  type AutomaticPlaces,
  type Organization,
  type OrganizationResult,
  type OrganizedSession,
  type OrganizeMode,
  type PlaceChange,
  type PlaceGround,
  type PlaceWait,
  type SessionAbility,
  type SessionView,
  type WorkstreamsSnapshot,
} from "./api-types.ts";
import type { Db } from "./db.ts";
import { AuditLog } from "./messaging/audit.ts";
import type { AgentIntegration, Integrations } from "./messaging/integration.ts";
import { meetsTrust, SESSION_KEY, sessionKey, type AgentSessionPrincipal, type Principal } from "./messaging/principal.ts";
import {
  type Evidence,
  evidenceDigest,
  evidenceText,
  readEvidence,
  recordsPlace,
  referencePlace,
  references,
  type Related,
  related,
  STRONG,
  type TaskWork,
} from "./organize-evidence.ts";
import { EXTERNAL_LISTED, listedBy, PLACED_LISTED, placeOf, type PlaceShown } from "./session-place.ts";
import { type AgentCaller, type AgentOutcome, ClaimError, organizeOff, type WorkClaims } from "./working-claims.ts";
import { agentText, storedProgressReport } from "./working-reports.ts";
import type { TaskRecord, WorkingState } from "./working-state.ts";
import type { Checkouts } from "./workstream-checkouts.ts";
import { initiativeKey } from "./workstream-name.ts";
import { type SessionStanding, WorkstreamError, type Workstreams } from "./workstreams.ts";

export const ORGANIZE_LIMITS = {
  /** Sessions one call classifies, and one page of the overview shows. */
  batch: 40,
  /** Places and suggestions the engine writes in one pass. The rest follows in the next. */
  pass: 200,
  /** Suggestions from records that wait in one project at a time. */
  waiting: 200,
  /** Sessions the owner's page is given, newest first. Those in a workstream can be more (PLACED_LISTED). */
  listed: 500,
  /** Workstreams an agent is given to choose from. */
  choices: 100,
  /** How often a session, or a leader, is reminded for the same evidence. */
  reminders: 3,
  /** Changes the owner's page is given. */
  recent: 50,
  purpose: TEAM_LIMITS.workstreamPurposeChars,
  why: 300,
  progress: 300,
};
/** How long where a folder is shown, and the checkout it is in, are kept. Both say only where a session is listed. */
const FOLDER_MS = 10 * 60_000;
/** The engine looks at a project again without a sign of change after this long. */
const LOOK_MS = 10 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

/** A top session as the ledger or its integration lists it. */
interface Known {
  key: string;
  agent: string;
  id: string;
  title: string | null;
  /** The title is a name the user or the client gave, not one cut from a prompt or of unknown origin. */
  named: boolean;
  cwd: string | null;
  file: string | null;
  client: string | null;
  startedAt: number | null;
  updatedAt: number | null;
  /** The project its folder is shown in. */
  home: string | null;
  listed?: SessionView;
}
interface Stream {
  id: string;
  name: string;
  purpose: string;
  hidden: boolean;
  active: boolean;
}
interface PlaceRow {
  seq: number;
  id: string;
  project: string;
  session: string;
  workstream: string | null;
  create_name: string | null;
  create_purpose: string | null;
  ground: PlaceGround;
  author: string;
  why: string;
  evidence: string;
  tasks: string;
  waits: PlaceWait | null;
  prior: string | null;
  approved: number;
  state: "waiting" | "placed" | "ended";
  reason: string | null;
  at: number;
  placed_at: number | null;
}
interface Purpose {
  purpose: string;
  also: string;
  evidence: string;
  at: number;
}
/** Whose word a place is: the session's own or the leader's call, or the engine's reading of the records. */
type Author = { kind: "session"; session: string; integration: string; trust: AgentSessionPrincipal["trust"] } | { kind: "engine" };
interface Ground {
  ground: PlaceGround;
  why: string;
  author: Author;
  /** The tasks a place from records was made from, where it is put back: they aren't read from what is known now. */
  tasks?: string;
  /** Two workstreams are said to be one: that is new, whatever is known of each session. */
  merging?: true;
  /** What the leader whose word it is may see: whether anything new is known is judged by that alone. */
  visible?: Visibility | null;
}
type Settled = "placed" | "unchanged" | "waiting" | "kept";
interface Task {
  record: TaskRecord;
  stream: string | null;
  column: BoardColumn;
  proposed: boolean;
}

/** One project as the ledger has it now. Read once for an answer or a pass, and kept in step with what that writes. */
interface Scene {
  project: string;
  at: number;
  policy: OrganizeMode;
  perDay: number;
  streams: Map<string, Stream>;
  sessions: Map<string, Known>;
  tasks: Map<string, Task>;
  choices: Map<string, WorkstreamsSnapshot["sessions"][number]>;
  matches: Map<string, string>;
  places: Map<string, PlaceRow>;
  waiting: Map<string, PlaceRow>;
  purposes: Map<string, { session?: Purpose; lead?: Purpose }>;
  worked: Map<string, TaskWork[]>;
  reviewed: Map<string, Array<{ task: string; stream: string | null }>>;
  /** The tasks each works on now. */
  live: Map<string, Array<{ task: string; as: "work" | "review" }>>;
  assigned: Map<string, string[]>;
  /** The tasks each was offered and hasn't answered about. */
  offered: Map<string, string[]>;
  /** The tasks each session ever held here, and those some run of the project, ended or not, still names it for. */
  named: Map<string, Set<string>>;
  recorded: Map<string, Set<string>>;
  cited: Map<string, Set<string>>;
  planned: Map<string, string>;
  /** What is known of each session, as a place keeps it, once read. */
  facts: Map<string, string>;
}

export interface OrganizeDeps {
  integrations: Integrations;
  state: WorkingState;
  workstreams: Pick<Workstreams, "now" | "organizeWithin" | "createRefusal" | "revision" | "ownerUsed" | "nameUsed">;
  claims: () => Pick<WorkClaims, "settings" | "leadsProject" | "anonymousTo" | "projectIdentity" | "inProject">;
  access: { check(principal: AgentSessionPrincipal, integration: string): { ok: boolean } };
  /** The project the Workbench shows a folder in (src/session-projects.ts). */
  shownIn: (folder: string) => string | null;
  /** The registered folders, as one text: where folders are shown is read again once it changes. */
  registered?: () => string;
  /** The project a folder is in now, undefined when that can't be told (Projects.onlyProject): for what an agent is shown. */
  onlyProject: (folder: string) => string | null | undefined;
  standing: (session: string) => SessionStanding;
  checkouts: Checkouts;
  offered: (agent: string, tool: string) => unknown;
  /** Whether a session runs, waits or is closed, and takes messages: what the Workbench shows of it. */
  presence?: (session: Known) => { state: SessionView["state"]; reachable: boolean };
  onChange?: () => void;
  clock?: () => number;
}

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const push = <K, V>(map: Map<K, V[]>, key: K, value: V) => void (map.get(key)?.push(value) ?? map.set(key, [value]));
const invalid = (message: string) => new ClaimError("invalid", message);
const notLeader = () =>
  new ClaimError("not-leader", "Only the session that leads this project's Team may do this. You can organize your own session: leave `session` out.");
/** What the engine reads from the ledger itself. The rest is an agent's word. */
const ENGINE: Record<PlaceGround, boolean> = { records: true, reference: true, worktree: true, session: false, lead: false };
const FOLDER_UNKNOWN = "Agent Connector can't verify this project's folder now. Try again later.";
const authorOf = (row: PlaceRow) => JSON.parse(row.author) as Author;
/** A listed session as its access is checked: nothing vouches for it here. */
const principalOf = (s: Known): AgentSessionPrincipal => ({
  kind: "agent-session",
  agent: s.agent,
  sessionId: s.id,
  workspace: s.cwd,
  evidence: [],
  trust: "routing",
});

/** What an agent asked for, checked on its own. */
interface Asked {
  session: string | null;
  purpose: string | null;
  also: string[];
  to: { existing: string } | { create: { name: string; purpose: string; distinct: boolean } } | null;
}

export class Organizer {
  private readonly db: Db;
  private readonly deps: OrganizeDeps;
  private readonly clock: () => number;
  private readonly audit: AuditLog;
  private readonly homes = new Map<string, { at: number; project: string | null }>();
  private registered = "";
  private readonly roots = new Map<string, { at: number; found: { root: string; since: number } | null }>();
  /** What each project looked like at the engine's last pass, and when that was. */
  private readonly looked = new Map<string, { stamp: string; at: number }>();
  /** How a session's state is read, once the server that knows the running clients is up. */
  presence?: OrganizeDeps["presence"];

  constructor(db: Db, deps: OrganizeDeps) {
    this.db = db;
    this.deps = deps;
    this.clock = deps.clock ?? Date.now;
    this.audit = new AuditLog(db);
    this.presence = deps.presence;
  }

  // ---- the owner's page ----

  /** A project's workstreams and every top session the Workbench shows in it, whatever the setting is. A plain read. */
  view(project: string, visible: (session: string) => boolean = () => true): Organization {
    return this.reading(() => {
      const scene = this.scene(project);
      const roles = this.roles(scene);
      // Whoever has a part here now is in the answer wherever the owner has put them, and whatever else there is to list.
      const part = (s: Known) => [scene.live, scene.assigned, scene.offered, roles].some((held) => held.has(s.key));
      const shown = [...scene.sessions.values()].filter((s) => visible(s.key) && (this.shownHere(scene, s) || part(s)));
      shown.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || (a.key < b.key ? -1 : 1));
      // Where there are more than can be listed, those in a workstream come before the rest, however old they are.
      const placed = shown.filter((s) => scene.streams.has(this.shown(scene, s).stream ?? ""));
      const first = [...new Set([...shown.filter(part), ...placed])].slice(0, PLACED_LISTED);
      const listed = new Set([...new Set([...first, ...shown])].slice(0, Math.max(first.length, ORGANIZE_LIMITS.listed)).map((s) => s.key));
      const streams = this.streamsOf(scene);
      return {
        schema: ORGANIZATION_SCHEMA,
        project,
        policy: scene.policy,
        revision: this.revision(),
        at: scene.at,
        leader: [...roles].find(([, held]) => held.some((r) => r.leads && !r.workstream))?.[0] ?? null,
        workstreams: streams,
        sessions: this.describe(
          scene,
          shown.filter((s) => listed.has(s.key)),
          roles,
        ),
        waiting: [...scene.waiting.values()]
          .filter((w) => visible(w.session))
          .sort((a, b) => a.seq - b.seq)
          .map((w) => ({
            id: w.id,
            session: w.session,
            workstream: w.workstream,
            create: w.create_name === null ? null : { name: w.create_name, purpose: w.create_purpose ?? "" },
            by: w.ground,
            why: w.why,
            waits: w.waits as PlaceWait,
            at: w.at,
          })),
        recent: this.recent(project, visible),
        standing: [...scene.places.keys()].filter(visible).length,
        placed: { all: placed.length, automatic: placed.filter((s) => this.shown(scene, s).source === "automatic").length },
        moreSessions: shown.length - listed.size,
      };
    });
  }

  /**
   * The workstream each session of a project is shown in, by session key, null where it is in none: every session the
   * project has, where `view` gives the owner's page only as many as a page lists. For a count that must not depend
   * on how many newer sessions there are (headless runs, src/headless-runs.ts). A plain read.
   */
  placed(project: string, visible: (session: string) => boolean = () => true): Map<string, string | null> {
    return this.reading(() => {
      const scene = this.scene(project);
      return new Map(
        [...scene.sessions.values()]
          .filter((s) => visible(s.key))
          .map((s) => {
            const at = this.shown(scene, s).stream;
            return [s.key, at && scene.streams.has(at) ? at : null];
          }),
      );
    });
  }

  /** Every automatic place that stands, of all projects, and how many suggestions wait in each. */
  places(visible: (session: string) => boolean = () => true): AutomaticPlaces {
    return this.reading(() => {
      const waiting = new Map<string, number>();
      for (const w of this.all<{ project: string; session: string }>("SELECT project, session FROM session_places WHERE state = 'waiting' ORDER BY seq"))
        if (visible(w.session)) waiting.set(w.project, (waiting.get(w.project) ?? 0) + 1);
      return {
        schema: ORGANIZATION_SCHEMA,
        revision: this.revision(),
        places: this.all<AutomaticPlace>(
          "SELECT id, session, project, workstream, ground AS by, why, placed_at AS at FROM session_places WHERE state = 'placed' ORDER BY seq",
        ).filter((p) => visible(p.session)),
        waiting: [...waiting].map(([project, count]) => ({ project, count })),
      };
    });
  }

  /** The sessions the Workbench lists however old they are: those organization placed, also where the owner put them in another workstream since. */
  listed(): string[] {
    return this.reading(() => this.organized().slice(0, PLACED_LISTED));
  }

  private organized(): string[] {
    const placed = this.all<{ session: string; stands: number }>(
      `SELECT session, max(state = 'placed') AS stands FROM session_places WHERE placed_at IS NOT NULL GROUP BY session ORDER BY max(placed_at) DESC, session`,
    );
    if (!placed.length) return [];
    const chosen = new Set(this.deps.workstreams.now().sessions.flatMap((c) => (c.applies && c.target.kind === "workstream" ? [c.session] : [])));
    return placed.filter((p) => p.stands || chosen.has(p.session)).map((p) => p.session);
  }

  /** The newest changes this reader may see: those of other sessions take none of the room. */
  private recent(project: string, visible: (session: string) => boolean): PlaceChange[] {
    const newest = this.db.prepare(
      `SELECT p.*, b.workstream AS was FROM session_places p LEFT JOIN session_places b ON b.id = p.prior
        WHERE p.project = ? AND p.placed_at IS NOT NULL ORDER BY p.placed_at DESC, p.seq DESC`,
    );
    const rows: Array<PlaceRow & { was: string | null }> = [];
    for (const row of newest.iterate(project)) {
      const p = row as unknown as (typeof rows)[number];
      if (visible(p.session) && rows.push(p) === ORGANIZE_LIMITS.recent) break;
    }
    return rows.map((p) => {
      const author = authorOf(p);
      return {
        id: p.id,
        at: p.placed_at as number,
        session: p.session,
        from: p.was,
        to: p.workstream as string,
        by: p.ground,
        author: author.kind === "session" ? author.session : null,
        approved: !!p.approved,
        ended: p.reason as PlaceChange["ended"],
      };
    });
  }

  /** What the owner decides: suggestions by their ids, and places taken back. What can't be done any more is left out, and said. */
  decide(raw: unknown): OrganizationResult {
    const { project, action, ids, revision } = (raw ?? {}) as Record<string, unknown>;
    if (typeof project !== "string" || !project) throw invalid("A project is required.");
    if (action !== "approve" && action !== "decline" && action !== "undo") throw invalid("Unsupported organization action.");
    const all = ids === "all" && action === "undo";
    if (!all && (!Array.isArray(ids) || !ids.length || ids.length > 500 || !ids.every((id) => typeof id === "string" && id.length <= 64)))
      throw invalid("ids lists what to decide, by the ids shown.");
    return this.writing(() => {
      if (all && revision !== this.revision()) throw new ClaimError("stale", "Sessions were organized since. Look again before you undo everything.");
      // Another folder at the project's path gets nothing that was asked or said for the first: this ends it.
      if (this.deps.claims().settings(project).organize !== "off") this.identified(project);
      const scene = this.scene(project);
      const owner: Principal = { kind: "user" };
      const result: OrganizationResult = { done: 0, skipped: [], notes: [] };
      const named = all ? [...scene.places.values()].map((p) => p.id) : [...new Set(ids as string[])];
      for (const id of named) {
        const row = this.one<PlaceRow>("SELECT * FROM session_places WHERE id = ? AND project = ?", id, project);
        const wanted = action === "undo" ? "placed" : "waiting";
        const reason =
          row?.state !== wanted
            ? action === "undo"
              ? "It was placed anew or taken back since."
              : "It isn't waiting any more."
            : action === "approve"
              ? this.approve(scene, row, owner)
              : action === "decline"
                ? this.end(scene, row, "declined")
                : this.undo(scene, row, owner, all, result.notes);
        if (reason) result.skipped.push({ id, reason });
        else {
          result.done++;
          this.audit.record(owner, `organize-${action}`, id, action === "undo" ? "undone" : `${action}d`, null, scene.at);
        }
      }
      return result;
    });
  }

  private approve(scene: Scene, row: PlaceRow, owner: Principal): string | null {
    if (!this.same(scene.project)) return FOLDER_UNKNOWN;
    const session = scene.sessions.get(row.session);
    if (!session || !this.belongs(scene, session)) return "The session isn't in this project any more.";
    let to = row.workstream;
    if (row.create_name !== null) {
      const made = this.make(scene, row.create_name, row.create_purpose ?? "", authorOf(row), owner);
      if ("waits" in made)
        return made.waits === "limit"
          ? "The project has no room for another workstream."
          : "Its name is taken now. Place the session by hand, or decline this.";
      to = made.stream;
    }
    if (!to || !scene.streams.get(to)?.active) return "That workstream isn't there any more.";
    this.place(scene, row.session, to, { ground: row.ground, why: row.why, author: authorOf(row) }, owner, true);
    return null;
  }

  /** Takes back one place. After a move the session is where it was, if it could be there now. With `all`, nothing comes back. */
  private undo(scene: Scene, row: PlaceRow, owner: Principal, all: boolean, notes: string[]): null {
    this.end(scene, row, "undone");
    const before = all ? undefined : this.before(row);
    if (before) {
      const stays = this.reopened(scene, row.session, before.workstream, owner);
      if (stays) notes.push(`It is taken back. ${stays}`);
      else this.putBack(scene, before);
    }
    this.clear(scene, row.workstream as string, owner);
    return null;
  }

  /** The place a session was moved out of to this one. */
  private before(row: PlaceRow): (PlaceRow & { workstream: string }) | undefined {
    const was = row.prior ? this.one<PlaceRow>("SELECT * FROM session_places WHERE id = ?", row.prior) : undefined;
    return was?.reason === "moved" && was.workstream ? { ...was, workstream: was.workstream } : undefined;
  }

  private putBack(scene: Scene, was: PlaceRow & { workstream: string }) {
    // One from records still rests on the tasks it was made from, wherever those are now (`rests`). What is known now is
    // known to it all the same: that moves the session no second time.
    const g: Ground = { ground: was.ground, why: was.why, author: authorOf(was), tasks: was.tasks };
    this.insert(scene, was.session, was.workstream, g, null, !!was.approved);
  }

  /** Whether a session can go back to where a move took it from, which is opened again for that. Otherwise why not, for the owner. */
  private reopened(scene: Scene, key: string, stream: string, owner: Principal): string | null {
    if (!this.same(scene.project)) return `The session isn't put back where it was. ${FOLDER_UNKNOWN}`;
    const session = scene.sessions.get(key);
    const was = scene.streams.get(stream);
    if (!session || !this.belongs(scene, session)) return "The session isn't in this project any more.";
    if (!was || this.pinned(scene, key) || this.barred(scene, key, was.name, stream))
      return `The session isn't put back in "${was?.name ?? "the workstream before"}": you had taken it out of there, or declined it.`;
    if (was.active) return null;
    const stays = `"${was.name}", where the session was before, stays archived`;
    if (!this.untouched(stream, true)) return `${stays}.`;
    const refused = this.deps.workstreams.createRefusal(scene.project, was.name)?.code;
    if (refused === "limit") return `${stays}: the project has no room for another workstream.`;
    if (refused || this.nameHeld(scene, initiativeKey(was.name) as string, stream)) return `${stays}: something else has its name now, or asks for it.`;
    this.bringBack(scene, stream, owner);
    return null;
  }

  /** Which words of a workstream organization made are an agent's still: what the owner changed is the owner's. */
  wordsOf(workstream: string): { name?: true; purpose?: true } | null {
    const row = this.one<{ name: string; purpose: string; given: string; said: string | null }>(
      `SELECT o.name, o.purpose, w.name AS given, n.purpose AS said FROM organized_workstreams o JOIN workstreams w ON w.id = o.workstream
        LEFT JOIN team_workstream_notes n ON n.workstream = o.workstream WHERE o.workstream = ?`,
      workstream,
    );
    if (!row) return null;
    const words = { ...(row.name === row.given && { name: true as const }), ...(row.purpose && row.purpose === row.said && { purpose: true as const }) };
    return Object.keys(words).length ? words : null;
  }

  // ---- agents ----

  /** Refuses a call its caller may not make now: before anything else, and again before a stored answer is repeated. */
  again(caller: AgentCaller, project: string | null, args: Record<string, unknown>): void {
    this.open(project);
    if (!this.within(caller, project as string))
      throw new ClaimError(
        "scope-unavailable",
        "Agent Connector can't verify that this session's folder is in this project now. Nothing was changed. Try again later.",
      );
    const me = sessionKey(caller.principal);
    const { entries, merge } = asked(args);
    if ((merge.length || entries.some((e) => e.session !== null && e.session !== me)) && !this.deps.claims().leadsProject(caller, project as string))
      throw notLeader();
  }

  /** organize_sessions, inside the claims' agent write (WorkClaims.organizeSessions). What it returns is stored: ids and outcomes only. */
  answer(caller: AgentCaller, project: string | null, args: Record<string, unknown>, at: number): AgentOutcome {
    this.again(caller, project, args);
    const { entries, merge } = asked(args);
    const me = sessionKey(caller.principal);
    const scene = this.scene(project as string, at);
    const leads = this.deps.claims().leadsProject(caller, scene.project);
    const visible = leads ? this.visibility(scene, caller) : null;
    const author: Author = { kind: "session", session: me, integration: caller.integration, trust: caller.principal.trust };
    /** What this very call made: the entries that name it together join it. */
    const made = new Map<string, string>();
    const results = entries.map((e) => {
      const key = e.session ?? me;
      const base = e.session === null ? {} : { session: key };
      if (!this.named(scene, key, me, visible)) {
        if (key !== me) return { ...base, outcome: "kept" };
        throw new ClaimError(
          "unknown-session",
          "Agent Connector doesn't list this session as a top session of this project now. A session that works for another is shown with it. Otherwise try once more later.",
        );
      }
      const by = key === me ? "session" : "lead";
      this.noted(scene, key, by, e, author, visible);
      if (this.pinned(scene, key)) return { ...base, outcome: "kept" };
      if (!e.to) return { ...base, outcome: "noted" };
      const purpose = e.purpose ?? scene.purposes.get(key)?.[by]?.purpose ?? "";
      const g: Ground = {
        ground: by,
        author,
        why: clip(purpose ? `${by === "session" ? "It says" : "The leader says"}: ${purpose}` : "", ORGANIZE_LIMITS.why),
        ...(by === "lead" && { visible }),
      };
      if ("existing" in e.to) {
        const to = this.seen(scene, e.to.existing);
        return to ? { ...base, ...this.outcome(scene, key, this.settle(scene, key, to.id, g, caller.principal)) } : { ...base, outcome: "choose" };
      }
      const { name } = e.to.create;
      const same = made.get(initiativeKey(name) as string);
      if (same) return { ...base, ...this.outcome(scene, key, this.settle(scene, key, same, g, caller.principal)) };
      if (this.alike(scene, key, me, visible, e.to.create, purpose).length) return { ...base, outcome: "choose" };
      const done = this.create(scene, key, { name, purpose: e.to.create.purpose || purpose }, g, caller.principal);
      const place = scene.places.get(key);
      if (done === "placed" && place) made.set(initiativeKey(name) as string, place.workstream as string);
      return { ...base, ...this.outcome(scene, key, done) };
    });
    const merged = merge.map((m) => ({ ...m, outcome: this.merge(scene, m, author, caller.principal, visible as Visibility) }));
    return { ok: true, results, ...(merged.length > 0 && { merged }) };
  }

  /** Whether the caller may say or be told anything of a session: its own, or, for the leader, one it is shown. */
  private named(scene: Scene, key: string, me: string, visible: Visibility | null): boolean {
    const s = scene.sessions.get(key);
    return !!s && this.belongs(scene, s) && this.deps.standing(key) === "top" && (key === me || !!visible?.shows(s));
  }

  /**
   * The workstreams that a new one for this session may be the same as, by what its asker may know now. None: it can
   * be made. One that waits for the owner is offered like one that is there, and asking for exactly its name joins it.
   */
  private alike(
    scene: Scene,
    key: string,
    me: string,
    visible: Visibility | null,
    asked: { name: string; purpose: string; distinct: boolean },
    purpose: string,
  ): Related[] {
    const { name } = asked;
    const wanted = this.suggested(
      scene,
      [...scene.waiting.values()].filter((w) => w.session !== key),
    );
    const joins = wanted.some((s) => initiativeKey(s.name) === initiativeKey(name));
    const worked = new Map<string, number>();
    // Who holds a task the leader could review isn't told, not by counting it here either.
    for (const w of scene.worked.get(key) ?? [])
      if (w.stream && (key === me || !visible?.anonymous.has(w.task))) worked.set(w.stream, (worked.get(w.stream) ?? 0) + 1);
    return related(
      { name, purpose: asked.purpose || purpose, refs: references(name, asked.purpose, purpose, scene.sessions.get(key)?.title) },
      [
        ...[...scene.streams.values()].filter((s) => s.active && !s.hidden).map((s) => ({ ...s, refs: this.citedIn(scene, s.id) })),
        ...(joins ? [] : wanted).map((s) => ({ ...s, refs: new Set(references(s.name, s.purpose)) })),
      ],
      worked,
    ).filter((r) => r.sameName || !(asked.distinct || joins));
  }

  /** What an agent is told of one session: never why it waits, nor that a place is one it can't see. */
  private outcome(scene: Scene, key: string, outcome: Settled) {
    const at = scene.places.get(key)?.workstream;
    return { outcome, ...((outcome === "placed" || outcome === "unchanged") && at && this.seen(scene, at) && { workstream: at }) };
  }

  /**
   * The answer as its caller may read it now. What is stored is only what was done. Which workstreams look related,
   * their names, and whether anything may be said of another session are worked out here, for a first answer and a
   * repeated one alike.
   */
  present(caller: AgentCaller, args: Record<string, unknown>, outcome: AgentOutcome): AgentOutcome {
    if (!outcome.ok || !Array.isArray(outcome.results)) return outcome;
    const { entries } = asked(args);
    const me = sessionKey(caller.principal);
    const done = outcome.results as Array<{ outcome: string; workstream?: string }>;
    const merged = (outcome.merged ?? []) as Array<{ from: string; into: string; outcome: string }>;
    const told = this.deps.claims().inProject(caller, (project, at) => {
      if (!this.within(caller, project)) return null;
      const scene = this.scene(project, at);
      const visible = this.deps.claims().leadsProject(caller, project) ? this.visibility(scene, caller) : null;
      const known = (id: string) => !!scene.streams.get(id) && !scene.streams.get(id)?.hidden;
      const asks = [...scene.waiting.values()];
      return {
        results: done.map(({ outcome: was, workstream }, i) => {
          const { session, purpose, to } = entries[i];
          const key = session ?? me;
          const base = session === null ? {} : { session };
          if (key !== me && !this.named(scene, key, me, visible)) return { ...base, outcome: "kept" };
          const word = purpose ?? scene.purposes.get(key)?.[key === me ? "session" : "lead"]?.purpose ?? "";
          return {
            ...base,
            outcome: was,
            ...(workstream !== undefined && this.seen(scene, workstream) && { workstream }),
            ...(was === "choose" &&
              to &&
              "create" in to && {
                related: this.alike(scene, key, me, visible, to.create, word).map(({ id, ...r }) =>
                  r.suggested ? { name: asks.find((w) => w.id === id)?.create_name, ...r } : { id, ...r },
                ),
              }),
          };
        }),
        ...(merged.length > 0 && {
          merged: merged.map(({ from, into, outcome }) => ({ ...(known(from) && { from }), ...(known(into) && { into }), outcome })),
        }),
        ...(done.some((r) => r.outcome === "choose" || r.outcome === "noted") && {
          workstreams: this.choices(scene.streams),
          ...suggestedPart(this.suggested(scene, asks)),
        }),
      };
    });
    return {
      ok: true,
      ...(told ?? { results: done.map((r, i) => (entries[i].session === null ? { outcome: r.outcome } : { session: entries[i].session, outcome: "kept" })) }),
    };
  }

  /** team_overview: the leader's page of its project, at most 40 sessions of it, those that need a word first. */
  overview(caller: AgentCaller, cursor: unknown) {
    const from = typeof cursor === "string" ? /^([01])\.(\d+)\.(.+)$/.exec(cursor) : null;
    if (cursor !== undefined && !from) throw invalid("cursor is what the page before answered as next.");
    // The next page begins after the last session of the one before, not at a count: those the leader said something
    // of meanwhile are no longer among the first, and a count would pass over as many others.
    const after: At | null = from && [Number(from[1]), Number(from[2]), from[3]];
    const found = this.deps.claims().inProject(caller, (project, at) => {
      this.open(project);
      if (!this.within(caller, project) || !this.deps.claims().leadsProject(caller, project)) throw notLeader();
      const scene = this.scene(project, at);
      const visible = this.visibility(scene, caller);
      const here = [...scene.sessions.values()].filter((s) => this.shownHere(scene, s));
      const shown = here.filter((s) => visible.shows(s));
      const due = new Set(shown.filter((s) => this.due(scene, s, visible)).map((s) => s.key));
      const listedAt = (s: Known): At => [Number(due.has(s.key)), Math.trunc(s.updatedAt ?? 0), s.key];
      const rest = shown.sort((a, b) => listOrder(listedAt(a), listedAt(b))).filter((s) => !after || listOrder(listedAt(s), after) > 0);
      const page = rest.slice(0, ORGANIZE_LIMITS.batch);
      const rows = this.describe(scene, page, this.roles(scene), visible.anonymous);
      const ownRun = new Set(
        this.all<{ task: string }>("SELECT t.task FROM team_run_tasks t JOIN team_runs r ON r.id=t.run WHERE r.project=? AND r.state<>'ended'", project).map(
          (t) => t.task,
        ),
      );
      return {
        project,
        organize: scene.policy,
        workstreams: this.streamsOf(scene)
          .filter((s) => !s.hiddenFromAgents)
          .slice(0, ORGANIZE_LIMITS.choices)
          .map(({ hiddenFromAgents: _hidden, ...s }) => s),
        ...suggestedPart(this.suggested(scene, [...scene.waiting.values()])),
        sessions: rows.map((row, i) => this.forLeader(scene, page[i], row, due.has(row.session), ownRun)),
        total: shown.length,
        needWord: due.size,
        notShown: here.length - shown.length,
        next: page.length < rest.length ? listedAt(page.at(-1) as Known).join(".") : null,
      };
    });
    if (!found) throw organizeOff();
    return found;
  }

  private forLeader(scene: Scene, s: Known, row: OrganizedSession, due: boolean, ownRun: ReadonlySet<string>) {
    const seen = (id: string | null) => (id && this.seen(scene, id) ? id : null);
    const at = seen(row.place.workstream);
    // That its work now is what places it isn't said: the task can be one whose holder this leader isn't told of.
    const stands = scene.places.get(row.session);
    const by = row.place.by === "work" ? (stands?.workstream === at ? stands.ground : "records") : row.place.by;
    // Blockers are read through list_tasks with the caller's own run checks (ADR 0007).
    const blocked = row.tasks.some((t) => t.column === "blocked" && ownRun.has(t.id));
    const wait = this.waitsFor(scene, s);
    const waitsFor = wait && (seen(wait.workstream) ? { workstream: wait.workstream } : this.suggested(scene, [wait]).map(({ name }) => ({ create: name }))[0]);
    return {
      session: row.session,
      agent: row.agent,
      ...(row.model && { model: row.model }),
      state: row.state,
      reachable: row.reachable,
      can: row.can,
      ...(s.named && s.title ? { name: s.title } : { folder: s.cwd ? basename(s.cwd) : null, cites: references(s.title, scene.planned.get(s.key)) }),
      ...(row.purpose && { purpose: row.purpose, purposeBy: row.purposeBy }),
      place: at ? { workstream: at, by } : row.place.by === "owner" || row.place.workstream ? { workstream: null, organized: true } : null,
      ...(wait && { waiting: waitsFor ?? true }),
      also: row.also.filter((a) => seen(a.workstream)),
      roles: row.roles.map((r) => ({ ...r, ...(r.workstream && !seen(r.workstream) && { workstream: null, part: true }) })),
      tasks: row.tasks.map((t) => ({ ...t, workstream: seen(t.workstream) })),
      progress: row.progress,
      ...(row.blocker && (blocked ? { blocked: "Read it in list_tasks." } : { blocked: row.blocker })),
      pendingReviews: row.pendingReviews,
      children: row.children,
      ...(due && { needsWord: true }),
    };
  }

  /** Whether this caller can say where sessions of its project belong: they are organized, and it has the tool for it. */
  takes(caller: AgentCaller): boolean {
    const on = this.deps.claims().inProject(caller, (p) => this.deps.claims().settings(p).organize !== "off" && this.same(p) && this.within(caller, p));
    return !!on && !!this.deps.offered(caller.integration, "organize_sessions");
  }

  /** For list_tasks: a word to a session that nothing places, or to a leader some sessions wait for. Null: nothing to say. */
  asks(caller: AgentCaller): Record<string, unknown> | null {
    const project = this.deps.claims().inProject(caller, (p) => (this.identified(p) && this.within(caller, p) ? p : null));
    if (!project || !this.deps.offered(caller.integration, "organize_sessions")) return null;
    const leads = this.deps.claims().leadsProject(caller, project);
    return this.writing(() => {
      const scene = this.scene(project);
      const me = sessionKey(caller.principal);
      const own = scene.sessions.get(me);
      if (leads) {
        const visible = this.visibility(scene, caller);
        const due = [...scene.sessions.values()].filter((s) => s.key !== me && this.shownHere(scene, s) && visible.shows(s) && this.due(scene, s, visible));
        const set = evidenceDigest({ ...NOTHING, refs: due.map((s) => `${s.key} ${this.digest(scene, s, visible)}`) });
        if (due.length && this.remind(me, "project", set)) return { sessionsThatNeedAWord: due.length, read: "team_overview", answer: "organize_sessions" };
      }
      if (!own || !this.belongs(scene, own) || this.pinned(scene, me) || scene.waiting.has(me) || this.deps.standing(me) !== "top") return null;
      const place = scene.places.get(me);
      if ((place && STRONG[place.ground]) || recordsPlace(scene.worked.get(me) ?? [], null) || scene.purposes.get(me)?.session) return null;
      if (!this.remind(me, "own", this.digest(scene, own))) return null;
      return {
        thisSession: "Nothing says which workstream this session belongs to. Call organize_sessions once you know.",
        workstreams: this.choices(scene.streams),
        ...suggestedPart(this.suggested(scene, [...scene.waiting.values()])),
      };
    }, false);
  }

  private remind(session: string, about: "own" | "project", evidence: string): boolean {
    const was = this.one<{ evidence: string; count: number }>("SELECT evidence, count FROM session_reminders WHERE session = ? AND about = ?", session, about);
    const count = was?.evidence === evidence ? was.count + 1 : 1;
    if (count > ORGANIZE_LIMITS.reminders) return false;
    this.run(
      `INSERT INTO session_reminders(session, about, evidence, count) VALUES (?, ?, ?, ?)
       ON CONFLICT(session, about) DO UPDATE SET evidence = excluded.evidence, count = excluded.count`,
      session,
      about,
      evidence,
      count,
    );
    return true;
  }

  // ---- the engine ----

  /**
   * One pass over the projects whose sessions are organized: places from records, references and worktrees, and what
   * waited for a setting or a limit that no longer holds it. It reads a project only when something changed, or after
   * ten minutes. Whether anything was written.
   */
  tick(): boolean {
    const on = this.all<{ project: string }>("SELECT project FROM work_project_settings WHERE organize <> 'off' ORDER BY project");
    if (!on.length) return false;
    const stamp = JSON.stringify([
      this.deps.workstreams.revision(),
      this.one(`SELECT (SELECT max(seq) FROM work_events) AS events, (SELECT max(seq) FROM team_run_events) AS runs,
        (SELECT revision FROM organize_revision) AS places,
        (SELECT count(*) || ':' || count(title) || ':' || coalesce(sum(title_rank), 0) FROM sessions) AS sessions,
        (SELECT max(id) FROM plan_reports) AS plans, (SELECT count(*) FROM work_project_settings WHERE organize = 'auto') AS auto`),
    ]);
    const now = this.clock();
    let wrote = 0;
    for (const { project } of on) {
      const last = this.looked.get(project);
      if (last?.stamp === stamp && now - last.at < LOOK_MS) continue;
      const before = this.revision();
      const more = this.pass(project);
      wrote += this.revision() - before;
      // What it wrote can say something of other sessions, so the next pass looks once more. It then finds nothing new.
      this.looked.set(project, { stamp: more ? "" : stamp, at: now });
    }
    if (wrote) this.deps.onChange?.();
    return wrote > 0;
  }

  /** Whether there is more to do. */
  private pass(project: string): boolean {
    return this.writing(() => {
      if (!this.identified(project)) return false;
      const scene = this.scene(project);
      const engine: Principal = { kind: "system", component: "organize" };
      this.leave(scene, engine);
      let left = ORGANIZE_LIMITS.pass;
      const leaders = new Map<string, Visibility | null>();
      if (scene.policy === "auto")
        for (const w of [...scene.waiting.values()].sort((a, b) => a.seq - b.seq)) {
          if (left <= 0) return true;
          const session = scene.sessions.get(w.session);
          // What the engine suggested itself is worked out anew below, from the records as they are now.
          if ((w.waits !== "suggest" && w.waits !== "limit") || ENGINE[w.ground] || !session || !this.belongs(scene, session)) continue;
          const visible = this.stillAsked(scene, w, session, leaders);
          if (visible === null) continue;
          const g: Ground = { ground: w.ground, why: w.why, author: authorOf(w), visible };
          const done = w.workstream
            ? this.settle(scene, w.session, w.workstream, g, engine)
            : this.create(scene, w.session, { name: w.create_name as string, purpose: w.create_purpose ?? "" }, g, engine);
          if (done !== "waiting") left--;
        }
      for (const s of scene.sessions.values()) {
        if (left <= 0) return true;
        if (!this.belongs(scene, s) || this.pinned(scene, s.key)) continue;
        if (this.withdraw(scene, s, engine)) left--;
        const found = this.found(scene, s);
        const waiting = scene.waiting.get(s.key);
        // What the engine suggested before and finds no more is gone, also where what it finds now can't be suggested.
        if (waiting && ENGINE[waiting.ground] && found?.stream !== waiting.workstream) this.end(scene, waiting, "replaced");
        if (!found || (scene.policy === "suggest" && scene.waiting.size >= ORGANIZE_LIMITS.waiting && !scene.waiting.has(s.key))) continue;
        if (this.deps.standing(s.key) !== "top") continue;
        const before = scene.waiting.get(s.key)?.id;
        const done = this.settle(scene, s.key, found.stream, found, engine);
        if (done === "placed" || (done === "waiting" && scene.waiting.get(s.key)?.id !== before)) left--;
      }
      return false;
    }, false);
  }

  /**
   * Whether an agent's word that waited could be said now, and so be done without the owner: its session has access and is
   * verified to be in this project, the workstream isn't hidden from it, and, if it speaks of another session, it leads
   * this project and is shown that one.
   * Then what a leader may see. Null: the owner decides.
   */
  private stillAsked(scene: Scene, w: PlaceRow, about: Known, leaders: Map<string, Visibility | null>): Visibility | undefined | null {
    const author = authorOf(w);
    if (author.kind !== "session") return undefined;
    if (w.workstream && !this.seen(scene, w.workstream)) return null;
    const s = scene.sessions.get(author.session);
    if (!s?.cwd || this.deps.onlyProject(s.cwd) !== scene.project || !this.deps.access.check(principalOf(s), author.integration).ok) return null;
    if (w.ground !== "lead") return undefined;
    const caller: AgentCaller = { principal: { ...principalOf(s), trust: author.trust }, integration: author.integration, request: "" };
    const who = JSON.stringify([author.session, author.integration, author.trust]);
    if (!leaders.has(who)) leaders.set(who, this.deps.claims().leadsProject(caller, scene.project) ? this.visibility(scene, caller) : null);
    const visible = leaders.get(who) ?? null;
    return visible?.shows(about) ? visible : null;
  }

  /**
   * Whether a place from records still has any: a task there now, or one it was made from that the session held, that a
   * run still names it for, or that is gone. Not: only assignments that went to other sessions before this one began.
   */
  private rests(scene: Scene, place: PlaceRow): boolean {
    if (scene.worked.get(place.session)?.some((w) => w.stream === place.workstream)) return true;
    const own = scene.named.get(place.session);
    return (JSON.parse(place.tasks) as string[]).some((task) => own?.has(task) || !scene.tasks.has(task));
  }

  /** The tasks that spoke for a workstream when this was known. */
  private workedThere = (evidence: string, stream: string) =>
    readEvidence(evidence)
      .worked.filter((w) => w.stream === stream)
      .map((w) => w.task);

  /**
   * An assignment that went to another session before this one began it says nothing of this one any more. It is where
   * it was before, or nowhere. What the owner approved stays, and so does everything while nothing is done unasked.
   */
  private withdraw(scene: Scene, s: Known, engine: Principal): boolean {
    const place = scene.places.get(s.key);
    if (place?.ground !== "records" || place.approved || scene.policy !== "auto" || this.rests(scene, place)) return false;
    this.end(scene, place, "reassigned");
    const before = this.before(place);
    if (before && !this.reopened(scene, s.key, before.workstream, engine)) this.putBack(scene, before);
    this.audit.record(engine, "organize-place", place.id, "reassigned", null, scene.at);
    this.clear(scene, place.workstream as string, engine);
    return true;
  }

  /** Ends what sessions have here whose folder is another project's now: they are organized there, or not at all. */
  private leave(scene: Scene, engine: Principal) {
    for (const row of [...scene.waiting.values(), ...scene.places.values()]) {
      const s = scene.sessions.get(row.session);
      if (!s?.cwd || this.belongs(scene, s)) continue;
      const now = this.deps.onlyProject(s.cwd);
      if (!now || now === scene.project) continue;
      this.end(scene, row, "moved");
      if (row.state === "placed") this.clear(scene, row.workstream as string, engine);
    }
  }

  /** What the ledger alone says of a session's place, when it says something its place or a waiting word doesn't have yet. */
  private found(scene: Scene, s: Known): (Ground & { stream: string }) | null {
    const author: Author = { kind: "engine" };
    const place = scene.places.get(s.key);
    const waiting = scene.waiting.get(s.key);
    // An agent's word that waits in Suggest is answered by the owner, or by that agent. In Auto newer work goes first.
    if (scene.policy === "suggest" && waiting && !ENGINE[waiting.ground]) return null;
    const records = recordsPlace(scene.worked.get(s.key) ?? [], place?.workstream ?? null);
    if (records) {
      // Someone's word stands until it works on something newer than that word.
      const word = [place, waiting].filter((p): p is PlaceRow => !!p && p.ground !== "records" && STRONG[p.ground]);
      if (word.some((p) => records.newest <= (p.placed_at ?? p.at))) return null;
      if (place?.workstream === records.stream) return null;
      // It was moved on from there: only a task that wasn't there then puts it there again.
      const then = this.leftWith(s.key, records.stream);
      if (then && records.tasks.every((t) => then.has(t))) return null;
      const titles = records.tasks.map((t) => `"${scene.tasks.get(t)?.record.title ?? t}"`);
      return { stream: records.stream, ground: "records", author, why: clip(`It worked on ${titles.join(", ")}.`, ORGANIZE_LIMITS.why) };
    }
    if ((place && STRONG[place.ground]) || (waiting && STRONG[waiting.ground])) return null;
    const cites = referencePlace(references(s.title, scene.purposes.get(s.key)?.session?.purpose, scene.planned.get(s.key)), scene.cited);
    if (cites) return { stream: cites.stream, ground: "reference", author, why: `It cites ${cites.refs.join(", ")}, as the work there does.` };
    if (place?.ground === "reference") return null;
    const beside = this.beside(scene, s);
    return beside ? { stream: beside, ground: "worktree", author, why: "The other sessions in its Git worktree are there." } : null;
  }

  // ---- deciding ----

  /** What becomes of one answer or finding, in the order of the ADR's rules ("What happens to an answer"). */
  private settle(scene: Scene, key: string, to: string, g: Ground, actor: Principal): Settled {
    if (this.pinned(scene, key) || this.barred(scene, key, scene.streams.get(to)?.name, to)) return "kept";
    const known = scene.sessions.get(key) as Known;
    const facts = this.facts(scene, known);
    const place = scene.places.get(key);
    const waiting = scene.waiting.get(key);
    const stronger = !!place && STRONG[g.ground] && !STRONG[place.ground];
    if (place?.workstream === to) {
      // Said again on what is known now: that is what it rests on from here.
      if (stronger || !this.nothingNew(scene, place, known, g.visible)) {
        const ground = STRONG[g.ground] || !STRONG[place.ground] ? g : { ground: place.ground, why: place.why, author: authorOf(place) };
        const next = { ground: ground.ground, why: ground.why || place.why, author: JSON.stringify(ground.author), evidence: facts };
        this.run(
          "UPDATE session_places SET ground = ?, why = ?, author = ?, evidence = ? WHERE id = ?",
          next.ground,
          next.why,
          next.author,
          next.evidence,
          place.id,
        );
        Object.assign(place, next);
      }
      if (waiting && STRONG[g.ground]) this.end(scene, waiting, "replaced");
      return "unchanged";
    }
    const waits: PlaceWait | null =
      scene.policy === "suggest"
        ? "suggest"
        : place && !g.merging && !stronger && this.nothingNew(scene, place, known, g.visible)
          ? "same-evidence"
          : g.ground !== "records" && this.moved(key, to)
            ? "returned"
            : null;
    if (waits) return this.wait(scene, key, { workstream: to }, g, waits);
    this.place(scene, key, to, g, actor, false);
    return "placed";
  }

  /** The same for a workstream that doesn't exist yet. */
  private create(scene: Scene, key: string, wanted: { name: string; purpose: string }, g: Ground, actor: Principal): Settled {
    if (this.pinned(scene, key) || this.barred(scene, key, wanted.name)) return "kept";
    if (scene.policy === "suggest") {
      return this.wait(scene, key, wanted, g, this.nameFor(scene, initiativeKey(wanted.name) as string) ? "suggest" : "name");
    }
    const place = scene.places.get(key);
    if (place && STRONG[place.ground] && this.nothingNew(scene, place, scene.sessions.get(key) as Known, g.visible))
      return this.wait(scene, key, wanted, g, "same-evidence");
    const made = this.make(scene, wanted.name, wanted.purpose, g.author, actor);
    if ("waits" in made) return this.wait(scene, key, wanted, g, made.waits);
    return this.settle(scene, key, made.stream, g, actor);
  }

  /** Makes a workstream, or brings back one organization had cleared away. The owner's own approval passes the limit and the trust. */
  private make(scene: Scene, name: string, purpose: string, author: Author, actor: Principal): { stream: string } | { waits: PlaceWait } {
    const owner = actor.kind === "user";
    const key = initiativeKey(name) as string;
    const free = this.nameFor(scene, key);
    if (!free) return { waits: "name" };
    if (!owner && (author.kind !== "session" || !meetsTrust(author.trust, "corroborated"))) return { waits: "trust" };
    const { cleared } = free;
    const refused = this.deps.workstreams.createRefusal(scene.project, cleared ? (scene.streams.get(cleared) as Stream).name : name);
    if (refused?.code === "limit") return { waits: "limit" };
    if (refused?.code === "name-taken") return { waits: "name" };
    if (refused) throw new ClaimError("invalid", refused.message);
    if (cleared) {
      this.bringBack(scene, cleared, actor);
      if (purpose) this.describeStream(scene, cleared, purpose);
      return { stream: cleared };
    }
    const today = this.one<{ n: number }>(
      "SELECT count(*) AS n FROM organized_workstreams WHERE project = ? AND approved = 0 AND at > ?",
      scene.project,
      scene.at - DAY_MS,
    )?.n;
    if (!owner && (today ?? 0) >= scene.perDay) return { waits: "limit" };
    const stream = this.deps.workstreams.organizeWithin(scene.at, actor).create(scene.project, name);
    scene.streams.set(stream, { id: stream, name: name.trim(), purpose: "", hidden: false, active: true });
    this.run(
      "INSERT INTO organized_workstreams(workstream, project, name, purpose, author, approved, at) VALUES (?, ?, ?, '', ?, ?, ?)",
      stream,
      scene.project,
      name.trim(),
      JSON.stringify(author),
      owner ? 1 : 0,
      scene.at,
    );
    this.describeStream(scene, stream, purpose);
    this.waitFor(scene, key, stream);
    this.bump();
    return { stream };
  }

  /** Whoever waited for a workstream of this name waits for the one there is now. */
  private waitFor(scene: Scene, key: string, stream: string) {
    for (const w of scene.waiting.values())
      if (w.create_name !== null && initiativeKey(w.create_name) === key) {
        this.run("UPDATE session_places SET workstream = ?, create_name = NULL, create_purpose = NULL WHERE id = ?", stream, w.id);
        Object.assign(w, { workstream: stream, create_name: null, create_purpose: null });
      }
  }

  private describeStream(scene: Scene, stream: string, purpose: string) {
    this.run(
      `INSERT INTO team_workstream_notes(workstream, purpose, hidden, updated_at) VALUES (?, ?, 0, ?)
       ON CONFLICT(workstream) DO UPDATE SET purpose = excluded.purpose, updated_at = excluded.updated_at`,
      stream,
      purpose,
      scene.at,
    );
    this.run("UPDATE organized_workstreams SET purpose = ? WHERE workstream = ?", purpose, stream);
    (scene.streams.get(stream) as Stream).purpose = purpose;
  }

  /** The workstreams sessions asked for that aren't made yet, each once. One whose name agents can't know is held isn't said. */
  private suggested(of: Pick<Scene, "project" | "streams">, waiting: readonly PlaceRow[]): Suggestion[] {
    const found = new Map<string, Suggestion | null>();
    for (const w of [...waiting].sort((a, b) => a.seq - b.seq)) {
      const key = w.create_name === null ? null : initiativeKey(w.create_name);
      if (!key || found.has(key)) continue;
      found.set(key, this.nameFor(of, key) && { id: w.id, name: w.create_name as string, purpose: w.create_purpose ?? "", suggested: true });
    }
    return [...found.values()].filter((s) => s !== null);
  }

  /**
   * Whether a workstream can have this name without the owner. `cleared` is the one organization had made of that name
   * and cleared away itself: only its own hold on the name doesn't count. Null: something else has it, or asks for it.
   */
  private nameFor(of: Pick<Scene, "project" | "streams">, key: string): { cleared: string | null } | null {
    const cleared = this.clearedAs(of.project, key);
    return this.nameHeld(of, key, cleared) ? null : { cleared };
  }

  /** The workstream of this name that organization cleared away itself, if the owner hasn't touched it. */
  private clearedAs(project: string, key: string): string | null {
    const made = this.all<{ workstream: string; name: string }>(
      "SELECT workstream, name FROM organized_workstreams WHERE project = ? AND cleared = 1",
      project,
    );
    return made.find((o) => initiativeKey(o.name) === key && this.untouched(o.workstream, true))?.workstream ?? null;
  }

  /** Whether a workstream other than `except` has or had this name, or a waiting plan asks for it. */
  private nameHeld(scene: Pick<Scene, "project" | "streams">, key: string, except: string | null): boolean {
    if ([...scene.streams.values()].some((s) => s.id !== except && initiativeKey(s.name) === key)) return true;
    if (this.deps.workstreams.nameUsed(scene.project, key, except ?? undefined)) return true;
    return this.all<{ name: string | null }>(
      `SELECT json_extract(p.proposal, '$.workstream.create.name') AS name FROM team_plans p JOIN team_runs r ON r.id = p.run
        WHERE r.project = ? AND r.state <> 'ended' AND p.state = 'proposed'`,
      scene.project,
    ).some((p) => p.name !== null && initiativeKey(p.name) === key);
  }

  /**
   * The leader says that two workstreams are one: each session of the first is moved as if the leader had named the
   * other. So one it couldn't name stays: a session it isn't shown, or that isn't in this project any more.
   */
  private merge(
    scene: Scene,
    { from, into }: { from: string; into: string },
    author: Author,
    actor: Principal,
    visible: Visibility,
  ): "merged" | "waiting" | "kept" {
    const [a, b] = [this.seen(scene, from), this.seen(scene, into)];
    if (!a || !b || a === b || !this.untouched(from)) return "kept";
    const g: Ground = { ground: "lead", author, why: `The leader says it is the same as "${a.name}".`, merging: true, visible };
    for (const row of [...scene.waiting.values(), ...scene.places.values()].filter((p) => p.workstream === from)) {
      const s = scene.sessions.get(row.session);
      if (s && this.belongs(scene, s) && visible.shows(s)) this.settle(scene, s.key, into, g, actor);
    }
    this.clear(scene, from, actor);
    if (!scene.streams.get(from)?.active) return "merged";
    return [...scene.waiting.values()].some((w) => w.workstream === into && scene.places.get(w.session)?.workstream === from) ? "waiting" : "kept";
  }

  private wait(scene: Scene, key: string, to: { workstream: string } | { name: string; purpose: string }, g: Ground, waits: PlaceWait): Settled {
    const was = scene.waiting.get(key);
    const same =
      was && ("workstream" in to ? was.workstream === to.workstream : was.create_name !== null && initiativeKey(was.create_name) === initiativeKey(to.name));
    // An agent's word takes the place of the engine's suggestion of the same, and of another agent's: it stands when the
    // records change, or when that one no longer leads. A session's own word gives way to no leader's. Said again in
    // other words it is another request: the owner approves the words that were shown.
    const again = was?.author === JSON.stringify(g.author) && was.why === g.why && ("workstream" in to || was.create_purpose === to.purpose);
    const stays = ENGINE[g.ground] || (was?.ground === "session" && g.ground === "lead") || again;
    if (same && stays) {
      if (was.waits !== waits) {
        this.run("UPDATE session_places SET waits = ? WHERE id = ?", waits, was.id);
        was.waits = waits;
        this.bump();
      }
      return "waiting";
    }
    if (was) this.end(scene, was, "replaced");
    const row = this.row(scene, key, "workstream" in to ? { stream: to.workstream } : to, g, "waiting", { waits });
    scene.waiting.set(key, row);
    return "waiting";
  }

  /** Ends what the session had and places it, clearing away a workstream that this leaves empty. */
  private place(scene: Scene, key: string, to: string, g: Ground, actor: Principal, approved: boolean) {
    const was = scene.places.get(key);
    if (was) this.end(scene, was, "moved");
    const waiting = scene.waiting.get(key);
    if (waiting) this.end(scene, waiting, "replaced");
    const row = this.insert(scene, key, to, g, was?.id ?? null, approved);
    this.audit.record(actor, "organize-place", row.id, was ? "moved" : "placed", g.ground, scene.at);
    if (was) this.clear(scene, was.workstream as string, actor);
  }

  private insert(scene: Scene, key: string, to: string, g: Ground, prior: string | null, approved: boolean): PlaceRow {
    const row = this.row(scene, key, { stream: to }, g, "placed", { prior, approved });
    scene.places.set(key, row);
    return row;
  }

  private row(
    scene: Scene,
    session: string,
    to: { stream: string } | { name: string; purpose: string },
    g: Ground,
    state: "waiting" | "placed",
    more: { waits?: PlaceWait; prior?: string | null; approved?: boolean },
  ): PlaceRow {
    const id = randomUUID();
    const facts = this.facts(scene, scene.sessions.get(session) as Known);
    const tasks = g.tasks ?? JSON.stringify(g.ground === "records" && "stream" in to ? this.workedThere(facts, to.stream) : []);
    // A session is organized in one project. One whose folder became another's leaves what it had in the first.
    this.run(
      "UPDATE session_places SET state = 'ended', reason = 'moved', ended_at = ? WHERE session = ? AND project <> ? AND (state = 'waiting' OR state = ?)",
      scene.at,
      session,
      scene.project,
      state,
    );
    this.run(
      `INSERT INTO session_places(id, project, session, workstream, create_name, create_purpose, ground, author, why, evidence, tasks, waits, prior, approved, state, at, placed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      scene.project,
      session,
      "stream" in to ? to.stream : null,
      "stream" in to ? null : to.name.trim(),
      "stream" in to ? null : to.purpose,
      g.ground,
      JSON.stringify(g.author),
      g.why,
      facts,
      tasks,
      more.waits ?? null,
      more.prior ?? null,
      more.approved ? 1 : 0,
      state,
      scene.at,
      state === "placed" ? scene.at : null,
    );
    this.bump();
    return this.one<PlaceRow>("SELECT * FROM session_places WHERE id = ?", id) as PlaceRow;
  }

  private end(scene: Scene, row: PlaceRow, reason: "moved" | "replaced" | "undone" | "declined" | "reassigned"): null {
    this.run("UPDATE session_places SET state = 'ended', reason = ?, ended_at = ? WHERE id = ?", reason, scene.at, row.id);
    if (row.state === "placed") scene.places.delete(row.session);
    else scene.waiting.delete(row.session);
    this.bump();
    return null;
  }

  /** Archives a workstream organization made, once nothing is in it and the owner has put nothing in it. Whether it did. */
  private clear(scene: Scene, stream: string, actor: Principal): boolean {
    if ([...scene.places.values(), ...scene.waiting.values()].some((p) => p.workstream === stream) || !this.untouched(stream)) return false;
    this.deps.workstreams.organizeWithin(scene.at, actor).archive(stream);
    this.run("UPDATE organized_workstreams SET cleared = 1 WHERE workstream = ?", stream);
    (scene.streams.get(stream) as Stream).active = false;
    return true;
  }

  private bringBack(scene: Scene, stream: string, actor: Principal) {
    this.deps.workstreams.organizeWithin(scene.at, actor).restore(stream);
    // The ledger takes every restore for the owner's (the trigger organized_workstreams_kept). This one is organization's.
    this.run("UPDATE organized_workstreams SET cleared = 0, kept = 0 WHERE workstream = ?", stream);
    const back = scene.streams.get(stream) as Stream;
    back.active = true;
    this.waitFor(scene, initiativeKey(back.name) as string, stream);
    this.bump();
  }

  /** Whether organization made a workstream and the owner has put nothing in it since: no task, session, checkout, role, plan or word. */
  private untouched(stream: string, cleared = false): boolean {
    if (this.deps.workstreams.ownerUsed(stream)) return false;
    return !!this.one(
      `SELECT 1 FROM organized_workstreams o JOIN workstreams w ON w.id = o.workstream LEFT JOIN team_workstream_notes n ON n.workstream = w.id
        WHERE o.workstream = ? AND o.kept = 0 AND o.cleared = ? AND w.state = ? AND w.name = o.name AND coalesce(n.purpose, '') = o.purpose AND coalesce(n.hidden, 0) = 0
          AND NOT EXISTS (SELECT 1 FROM work_designations d WHERE d.scope = w.id)
          AND NOT EXISTS (SELECT 1 FROM work_task_scopes s WHERE s.scope = w.id)
          AND NOT EXISTS (SELECT 1 FROM team_plans p WHERE p.workstream = w.id OR json_extract(p.proposal, '$.workstream.existing') = w.id)`,
      stream,
      cleared ? 1 : 0,
      cleared ? "archived" : "active",
    );
  }

  /** The owner's own choice, or a verified checkout: nothing automatic goes over either. */
  private pinned = (scene: Scene, key: string) => scene.choices.has(key) || scene.matches.has(key);

  /**
   * Whether the owner took this session out of this workstream, or declined it there: never tried again by itself. One
   * declined before it was made is known by its name, whoever makes it later.
   */
  private barred(scene: Scene, key: string, name: string | undefined, to?: string): boolean {
    return this.all<{ workstream: string | null; asked: string | null; name: string | null }>(
      `SELECT p.workstream, p.create_name AS asked, w.name FROM session_places p LEFT JOIN workstreams w ON w.id = p.workstream
        WHERE p.session = ? AND p.project = ? AND p.reason IN ('undone', 'declined')`,
      key,
      scene.project,
    ).some((r) => {
      const refused = to === undefined ? (r.asked ?? r.name) : r.asked;
      return (to !== undefined && r.workstream === to) || (refused !== null && initiativeKey(refused) === initiativeKey(name));
    });
  }

  private moved(key: string, to: string): boolean {
    return !!this.one("SELECT 1 FROM session_places WHERE session = ? AND workstream = ? AND reason = 'moved' LIMIT 1", key, to);
  }

  /** The session's tasks in a workstream when it was last moved on from there to another one here, or null: it wasn't. */
  private leftWith(key: string, stream: string): Set<string> | null {
    const next = this.one<{ evidence: string }>(
      `SELECT n.evidence FROM session_places p JOIN session_places n ON n.session = p.session AND n.prior = p.id
        WHERE p.session = ? AND p.workstream = ? AND p.reason = 'moved' ORDER BY p.ended_at DESC, p.seq DESC LIMIT 1`,
      key,
      stream,
    );
    return next ? new Set(this.workedThere(next.evidence, stream)) : null;
  }

  /** Keeps what was said of a session, with what was known then: it is asked again only once that changed. */
  private noted(scene: Scene, key: string, by: "session" | "lead", e: Asked, author: Author, visible: Visibility | null) {
    const was = scene.purposes.get(key) ?? {};
    const purpose = e.purpose ?? was[by]?.purpose ?? "";
    const also = by === "session" ? [...new Set(e.also)].filter((id) => this.seen(scene, id)) : [];
    const next: Purpose = { purpose, also: JSON.stringify(also), evidence: "", at: scene.at };
    scene.purposes.set(key, { ...was, [by]: next });
    scene.facts.delete(key);
    const known = scene.sessions.get(key) as Known;
    next.evidence = by === "lead" && visible ? this.digest(scene, known, visible) : this.digest(scene, known);
    this.run(
      `INSERT INTO session_purposes(session, by, project, purpose, also, evidence, author, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(session, by) DO UPDATE SET project = excluded.project, purpose = excluded.purpose, also = excluded.also,
         evidence = excluded.evidence, author = excluded.author, at = excluded.at`,
      key,
      by,
      scene.project,
      purpose,
      next.also,
      next.evidence,
      JSON.stringify(author),
      scene.at,
    );
    this.bump();
  }

  // ---- whether it may be done at all ----

  /** Refuses unless the project's sessions are organized, for the folder the owner turned it on for. */
  private open(project: string | null) {
    if (!project || this.deps.claims().settings(project).organize === "off") throw organizeOff();
    if (!this.same(project))
      throw new ClaimError("scope-unavailable", "Agent Connector can't verify this project's folder now. Nothing was changed. Try again later.");
  }

  /** Whether the caller's folder is this project's and no other's, as far as can be told: a project's names are told to nobody else. */
  private within(caller: AgentCaller, project: string): boolean {
    const { workspace } = caller.principal;
    return !!workspace && this.deps.onlyProject(workspace) === project;
  }

  private same(project: string): boolean {
    const stored = this.one<{ organize_identity: string | null }>(
      "SELECT organize_identity FROM work_project_settings WHERE project = ?",
      project,
    )?.organize_identity;
    return !!stored && this.deps.claims().projectIdentity(project) === stored;
  }

  /** The same for the engine's own pass: where another folder stands at that path, organization ends there and its places with it. */
  private identified(project: string): boolean {
    if (this.deps.claims().settings(project).organize === "off") return false;
    if (this.same(project)) return true;
    if (this.deps.claims().projectIdentity(project) === null) return false;
    const at = this.clock();
    this.run("UPDATE work_project_settings SET organize = 'off', updated_at = ? WHERE project = ?", at, project);
    this.replaced(project, at);
    return false;
  }

  /** Ends a project's automatic places once another folder stands at its path, in the transaction of whoever found that out. */
  replaced(project: string, at: number): void {
    this.run("UPDATE session_places SET state = 'ended', reason = 'folder', ended_at = ? WHERE project = ? AND state <> 'ended'", at, project);
    this.audit.record({ kind: "system", component: "organize" }, "organize-off", project, "off", "Another folder is at the project's path.", at);
    this.bump();
  }

  // ---- what an agent may see ----

  private seen(scene: Scene, id: string): Stream | null {
    const s = scene.streams.get(id);
    return s?.active && !s.hidden ? s : null;
  }

  private choices = (streams: ReadonlyMap<string, Stream>) =>
    [...streams.values()]
      .filter((s) => s.active && !s.hidden)
      .slice(0, ORGANIZE_LIMITS.choices)
      .map(({ id, name, purpose }) => ({ id, name, purpose }));

  /**
   * Which sessions a leader is shown: those of an integration that lets its sessions be listed to a leader, with access,
   * and verified to be this project's: by the folder as it is now, or, once that is gone, by work the ledger records
   * here and nowhere else. Where the Workbench merely lists a session is not enough.
   */
  private visibility(scene: Scene, caller: AgentCaller): Visibility {
    const folders = new Map<string, string | null | undefined>();
    const projectOf = (cwd: string) => {
      if (!folders.has(cwd)) folders.set(cwd, this.deps.onlyProject(cwd));
      return folders.get(cwd);
    };
    const anonymous = this.deps.claims().anonymousTo(caller, scene.project);
    return {
      anonymous,
      shows: (s) => {
        const integration = this.deps.integrations.get(s.agent);
        if (!integration?.teamOverview) return false;
        if (integration.teamOverview === true ? integration.workbench?.desktopOnly : !integration.teamOverview(s.id)) return false;
        if (!this.deps.access.check(principalOf(s), integration.id).ok) return false;
        const at = s.cwd ? projectOf(s.cwd) : undefined;
        if (at !== undefined) return at === scene.project;
        const recorded = scene.recorded.get(s.key);
        return (!s.cwd || !existsSync(s.cwd)) && recorded?.size === 1 && recorded.has(scene.project);
      },
    };
  }

  /**
   * What waits for the owner about a session, as a leader is told of it: an agent's word. What the engine suggests is the
   * owner's to see: it can come from, or go with, a task whose holder a leader that reviews isn't told of.
   */
  private waitsFor(scene: Scene, s: Known): PlaceRow | undefined {
    const wait = scene.waiting.get(s.key);
    return wait && !ENGINE[wait.ground] ? wait : undefined;
  }

  /** Whether the leader has something to say of a session: nothing certain places it, and what is known changed since its last word. */
  private due(scene: Scene, s: Known, visible: Visibility): boolean {
    if (this.pinned(scene, s.key) || this.waitsFor(scene, s) || !this.belongs(scene, s)) return false;
    const place = scene.places.get(s.key);
    // A place from records is as certain where its task went to another since: the owner approved it, or it ends by itself.
    if (place && (place.ground === "records" || place.ground === "session")) return false;
    if (!place && recordsPlace(this.asShown(scene, { ...NOTHING, worked: scene.worked.get(s.key) ?? [] }, visible).worked, null)) return false;
    return scene.purposes.get(s.key)?.lead?.evidence !== this.digest(scene, s, visible);
  }

  // ---- reading the project ----

  private streams(project: string): Map<string, Stream> {
    return new Map(
      this.all<{ id: string; name: string; purpose: string | null; hidden: number | null; state: string }>(
        `SELECT w.id, w.name, w.state, n.purpose, n.hidden FROM workstreams w LEFT JOIN team_workstream_notes n ON n.workstream = w.id
          WHERE w.project = ? ORDER BY w.state, w.position, w.id`,
        project,
      ).map((w) => [w.id, { id: w.id, name: w.name, purpose: w.purpose ?? "", hidden: !!w.hidden, active: w.state === "active" }]),
    );
  }

  private scene(project: string, at = this.clock()): Scene {
    const settings = this.deps.claims().settings(project);
    const organized = this.deps.workstreams.now();
    const streams = this.streams(project);
    const every = this.deps.state.tasks();
    const byId = new Map(every.map((t) => [t.id, t]));
    const homes = new Map(organized.tasks.filter((p) => p.applies && p.project === project).map((p) => [JSON.stringify([p.task, p.createdAt]), p.workstream]));
    const claims = this.all<{ task: string; session: string; project: string; state: string; progress: BoardColumn; acquired_at: number }>(
      "SELECT task, session, project, state, progress, acquired_at FROM work_claims ORDER BY acquired_at, rowid",
    );
    const reviews = this.all<{ task: string; session: string; project: string; state: string }>(
      "SELECT task, session, project, state FROM work_reviews ORDER BY taken_at, id",
    );
    const held = new Map(claims.filter((c) => c.state === "active").map((c) => [c.task, c]));
    const proposed = new Set(this.all<{ task: string }>("SELECT task FROM work_proposals WHERE state = 'pending'").map((p) => p.task));
    const tasks = new Map<string, Task>();
    for (const t of every) {
      if (t.project !== project) continue;
      const stream = homes.get(JSON.stringify([t.id, t.createdAt])) ?? null;
      const column: BoardColumn =
        t.status !== "open" ? t.status : (held.get(t.id)?.progress ?? (t.dependencies.some((d) => byId.get(d)?.status !== "done") ? "waiting" : "ready"));
      tasks.set(t.id, { record: t, stream: stream && streams.get(stream)?.active ? stream : null, column, proposed: proposed.has(t.id) });
    }
    const scene: Scene = {
      project,
      at,
      policy: settings.organize,
      perDay: settings.limits.workstreamsPerDay,
      streams,
      sessions: new Map(),
      tasks,
      choices: new Map(organized.sessions.filter((c) => c.applies).map((c) => [c.session, c])),
      matches: new Map(organized.matches.filter((m) => m.applies).map((m) => [m.session, m.workstream])),
      places: new Map(),
      waiting: new Map(),
      purposes: new Map(),
      worked: new Map(),
      reviewed: new Map(),
      live: new Map(),
      assigned: new Map(),
      offered: new Map(),
      named: new Map(),
      recorded: new Map(),
      cited: new Map(),
      planned: new Map(),
      facts: new Map(),
    };
    for (const p of this.all<PlaceRow>("SELECT * FROM session_places WHERE project = ? AND state <> 'ended'", project))
      (p.state === "placed" ? scene.places : scene.waiting).set(p.session, { ...p });
    for (const p of this.all<Purpose & { session: string; by: "session" | "lead" }>("SELECT * FROM session_purposes WHERE project = ?", project))
      scene.purposes.set(p.session, { ...scene.purposes.get(p.session), [p.by]: p });
    const record = (session: string, of: string) => scene.recorded.set(session, (scene.recorded.get(session) ?? new Set()).add(of));
    for (const c of claims) {
      record(c.session, c.project);
      const task = tasks.get(c.task);
      // What it did while the task was another project's is that project's to know. What it holds now is here.
      if (!task || (c.project !== project && c.state !== "active")) continue;
      push(scene.worked, c.session, { task: c.task, stream: task.stream, at: c.acquired_at });
      if (c.state === "active") push(scene.live, c.session, { task: c.task, as: "work" });
    }
    const name = (session: string, task: string) => scene.named.set(session, (scene.named.get(session) ?? new Set()).add(task));
    for (const c of claims) if (c.project === project) name(c.session, c.task);
    for (const rt of this.all<{ agent: string; task: string }>(
      "SELECT rt.agent, rt.task FROM team_run_tasks rt JOIN team_runs r ON r.id = rt.run WHERE r.project = ? AND rt.agent IS NOT NULL",
      project,
    ))
      name(rt.agent, rt.task);
    // What a run assigns a session now, whether or not it could start yet.
    for (const a of this.all<{ task: string; agent: string; at: number }>(
      `SELECT rt.task, rt.agent, coalesce((SELECT max(e.at) FROM team_run_events e WHERE e.run = rt.run AND e.action = 'set-agent'
          AND json_extract(e.detail, '$.task') = rt.task AND json_extract(e.detail, '$.to') = rt.agent), rt.created_at) AS at
        FROM team_run_tasks rt JOIN team_runs r ON r.id = rt.run AND r.state <> 'ended' WHERE r.project = ? AND rt.agent IS NOT NULL`,
      project,
    )) {
      const task = tasks.get(a.task);
      if (!task || task.column === "done" || task.column === "cancelled") continue;
      record(a.agent, project);
      // One that another session holds is that one's to do, whoever the run names.
      if ((held.get(a.task)?.session ?? a.agent) === a.agent) push(scene.assigned, a.agent, a.task);
      if (!scene.worked.get(a.agent)?.some((w) => w.task === a.task)) push(scene.worked, a.agent, { task: a.task, stream: task.stream, at: a.at });
    }
    for (const o of this.all<{ session: string; task: string }>("SELECT session, task FROM work_offers WHERE project = ? AND state = 'pending'", project)) {
      if (!tasks.has(o.task)) continue;
      record(o.session, project);
      push(scene.offered, o.session, o.task);
    }
    for (const r of reviews) {
      record(r.session, r.project);
      const task = tasks.get(r.task);
      if (!task || (r.project !== project && r.state !== "active")) continue;
      push(scene.reviewed, r.session, { task: r.task, stream: task.stream });
      if (r.state === "active") push(scene.live, r.session, { task: r.task, as: "review" });
    }
    for (const d of this.all<{ session: string; project: string }>("SELECT session, project FROM work_designations WHERE state = 'live'"))
      record(d.session, d.project);
    const cite = (stream: string, ...texts: string[]) => {
      for (const ref of references(...texts)) scene.cited.set(ref, (scene.cited.get(ref) ?? new Set()).add(stream));
    };
    for (const s of streams.values()) if (s.active) cite(s.id, s.name, s.purpose);
    for (const t of tasks.values()) if (t.stream) cite(t.stream, t.record.title, t.record.objective, ...t.record.evidence.map((e) => `${e.label} ${e.ref}`));
    for (const p of this.all<{ session: string; body: string }>(
      "SELECT session, body FROM plan_reports WHERE id IN (SELECT max(id) FROM plan_reports GROUP BY session)",
    ))
      scene.planned.set(p.session, p.body);
    for (const s of this.known()) {
      const place = scene.places.get(s.key) ?? scene.waiting.get(s.key);
      const choice = scene.choices.get(s.key)?.target;
      const elsewhere = (choice?.kind === "workstream" && streams.has(choice.workstream)) || (choice?.kind === "general" && choice.project === project);
      if (s.home === project || place || elsewhere || streams.has(scene.matches.get(s.key) ?? "") || scene.recorded.get(s.key)?.has(project))
        scene.sessions.set(s.key, s);
    }
    return scene;
  }

  /** Every top session the Workbench lists: the ledger's, then those only an integration knows. */
  private known(): Known[] {
    const registered = this.deps.registered?.() ?? "";
    if (registered !== this.registered) this.homes.clear();
    this.registered = registered;
    const visibility = new Map(this.deps.integrations.all().map((i) => [i.id, i.workbench?.visibility?.()]));
    const used = this.db.prepare("SELECT 1 FROM events WHERE session = ? LIMIT 1");
    const rows = this.all<{
      key: string;
      agent: string;
      session_id: string;
      title: string | null;
      title_rank: number;
      cwd: string | null;
      file: string | null;
      client: string | null;
      started_at: number | null;
      updated_at: number;
    }>(
      "SELECT key, agent, session_id, title, title_rank, cwd, file, client, started_at, updated_at FROM sessions WHERE updated_at IS NOT NULL AND parent IS NULL",
    ).filter((r) => visibility.get(r.agent)?.(r.session_id, r.file, !!used.get(r.key)) ?? true);
    const found = new Map<string, Known>();
    for (const r of rows)
      found.set(r.key, {
        key: r.key,
        agent: r.agent,
        id: r.session_id,
        title: r.title,
        named: r.title !== null && r.title_rank < 2,
        cwd: r.cwd,
        file: r.file,
        client: r.client,
        startedAt: r.started_at,
        updatedAt: r.updated_at,
        home: this.home(r.cwd),
      });
    const placed = this.organized().filter((key) => !found.has(key));
    for (const { id, workbench } of this.deps.integrations.all()) {
      let listed: SessionView[] = [];
      try {
        if (workbench?.list) listed = listedBy(id, (limit, one) => workbench.list?.(limit, one) ?? [], EXTERNAL_LISTED, placed);
      } catch {
        // It can't be listed now: its sessions are looked at in the next pass.
      }
      for (const s of listed)
        if (s.agent === id && s.parentKey === undefined && !found.has(s.key))
          found.set(s.key, {
            key: s.key,
            agent: id,
            id: s.sessionId,
            title: s.title,
            named: false,
            cwd: s.cwd,
            file: null,
            client: s.client,
            startedAt: s.startedAt,
            updatedAt: s.updatedAt,
            home: this.home(s.cwd),
            listed: s,
          });
    }
    return [...found.values()];
  }

  private home(cwd: string | null): string | null {
    if (!cwd) return null;
    const now = this.clock();
    const kept = this.homes.get(cwd);
    if (kept && now - kept.at < FOLDER_MS) return kept.project;
    const project = this.deps.shownIn(cwd);
    if (this.homes.size > 5000) this.homes.clear();
    this.homes.set(cwd, { at: now, project });
    return project;
  }

  /** Where the Workbench shows a session, by the same order (src/session-place.ts). */
  private shown(scene: Scene, s: Known): PlaceShown {
    const automatic = scene.places.get(s.key)?.workstream;
    return placeOf({
      choice: scene.choices.get(s.key)?.target,
      match: scene.matches.get(s.key),
      work: (scene.live.get(s.key) ?? []).map((w) => scene.tasks.get(w.task)?.stream ?? null),
      ...(automatic && this.belongs(scene, s) && { automatic }),
      home: s.home,
      recorded: [...(scene.recorded.get(s.key) ?? [])],
    });
  }

  private shownHere(scene: Scene, s: Known): boolean {
    const at = this.shown(scene, s);
    if (at.stream) return scene.streams.has(at.stream);
    return at.project === scene.project;
  }

  /** Whether a session is this project's to organize: by its folder, or where no project is known for that, by its records. */
  private belongs(scene: Scene, s: Known): boolean {
    return placeOf({ work: [], home: s.home, recorded: [...(scene.recorded.get(s.key) ?? [])] }).project === scene.project;
  }

  private evidence(scene: Scene, s: Known, visible?: Visibility): Evidence {
    const purpose = scene.purposes.get(s.key)?.session?.purpose || null;
    const worked = scene.worked.get(s.key) ?? [];
    const all: Evidence = {
      name: s.named ? s.title : null,
      worked,
      reviewed: scene.reviewed.get(s.key) ?? [],
      refs: references(s.title, purpose, scene.planned.get(s.key)),
      purpose,
      beside: worked.length || purpose || visible ? null : this.beside(scene, s),
    };
    return visible ? this.asShown(scene, all, visible) : all;
  }

  /** Evidence without what a leader isn't told: who holds a task it could review, a hidden workstream, a worktree. */
  private asShown(scene: Scene, e: Evidence, visible: Visibility): Evidence {
    const shown = <T extends { task: string; stream: string | null }>(rows: readonly T[]) =>
      rows.filter((r) => !visible.anonymous.has(r.task)).map((r) => ({ ...r, stream: r.stream && !scene.streams.get(r.stream)?.hidden ? r.stream : null }));
    return { ...e, worked: shown(e.worked), reviewed: shown(e.reviewed), beside: null };
  }

  private digest = (scene: Scene, s: Known, visible?: Visibility) => evidenceDigest(this.evidence(scene, s, visible));

  /** All that is known of a session, as a place keeps it. */
  private facts(scene: Scene, s: Known): string {
    const facts = scene.facts.get(s.key) ?? evidenceText(this.evidence(scene, s));
    scene.facts.set(s.key, facts);
    return facts;
  }

  /** Whether nothing new is known of a session since it was placed, as far as the one who speaks may know. */
  private nothingNew(scene: Scene, place: PlaceRow, s: Known, visible: Visibility | null | undefined): boolean {
    if (!visible) return place.evidence === this.facts(scene, s);
    return evidenceText(this.asShown(scene, readEvidence(place.evidence), visible)) === evidenceText(this.evidence(scene, s, visible));
  }

  /** The one workstream of the others that worked in the same linked worktree. A place that rests on the worktree itself says nothing. */
  private beside(scene: Scene, s: Known): string | null {
    const at = s.cwd ? this.worktree(scene, s.cwd) : null;
    if (!at || (s.startedAt ?? 0) < at.since) return null;
    const found = new Set<string>();
    for (const o of scene.sessions.values()) {
      if (o.key === s.key || !o.cwd || o.home !== scene.project || this.worktree(scene, o.cwd)?.root !== at.root) continue;
      if (scene.places.get(o.key)?.ground === "worktree" && !this.pinned(scene, o.key)) continue;
      const stream = this.shown(scene, o).stream;
      if (stream) found.add(stream);
    }
    const [only] = found;
    return found.size === 1 && scene.streams.get(only)?.active ? only : null;
  }

  private worktree(scene: Scene, cwd: string): { root: string; since: number } | null {
    const now = this.clock();
    let kept = this.roots.get(cwd);
    if (!kept || now - kept.at >= FOLDER_MS) {
      const c = this.deps.checkouts.verify(cwd);
      kept = { at: now, found: c && c.project === scene.project && c.root !== c.project ? { root: c.root, since: c.since } : null };
      if (this.roots.size > 5000) this.roots.clear();
      this.roots.set(cwd, kept);
    }
    return kept.found;
  }

  private citedIn = (scene: Scene, stream: string) => new Set([...scene.cited].filter(([, streams]) => streams.has(stream)).map(([ref]) => ref));

  // ---- describing it ----

  private streamsOf(scene: Scene): Organization["workstreams"] {
    const made = new Set(
      this.all<{ workstream: string }>("SELECT workstream FROM organized_workstreams WHERE project = ?", scene.project).map((o) => o.workstream),
    );
    return [...scene.streams.values()]
      .filter((s) => s.active)
      .map((s) => {
        const its = [...scene.tasks.values()].filter((t) => t.stream === s.id && t.column !== "cancelled");
        const count = (which: (t: Task) => boolean) => its.filter(which).length;
        return {
          id: s.id,
          name: s.name,
          purpose: s.purpose,
          hiddenFromAgents: s.hidden,
          madeBy: made.has(s.id) ? ("organization" as const) : ("owner" as const),
          tasks: {
            total: its.length,
            done: count((t) => t.column === "done"),
            blocked: count((t) => t.column === "blocked"),
            review: count((t) => t.column !== "done" && t.proposed),
          },
        };
      });
  }

  private roles(scene: Scene): Map<string, Array<{ role: string; label: string; workstream: string | null; leads: boolean }>> {
    const held = new Map<string, Array<{ role: string; label: string; workstream: string | null; leads: boolean }>>();
    for (const d of this.all<{ session: string; role: string; label: string; scope: string; actions: string }>(
      "SELECT session, role, label, scope, actions FROM work_designations WHERE project = ? AND state = 'live' ORDER BY created_at, id",
      scene.project,
    ))
      push(held, d.session, { role: d.role, label: d.label, workstream: d.scope || null, leads: (JSON.parse(d.actions) as string[]).includes("oversee") });
    return held;
  }

  private can(integration: AgentIntegration | undefined): SessionAbility[] {
    const tools: Array<[SessionAbility, string]> = [
      ["claim", "claim_task"],
      ["review", "review_task"],
      ["plan", "propose_plan"],
      ["organize", "organize_sessions"],
    ];
    return integration ? tools.filter(([, tool]) => this.deps.offered(integration.id, tool)).map(([ability]) => ability) : [];
  }

  /** `hidden`: tasks left out, with all that was said on them. */
  private describe(
    scene: Scene,
    sessions: readonly Known[],
    roles: ReturnType<Organizer["roles"]>,
    hidden: ReadonlySet<string> = new Set(),
  ): OrganizedSession[] {
    const can = new Map<string, SessionAbility[]>();
    const under = new Map<string, string[]>();
    for (const r of this.all<{ key: string; parent: string }>("SELECT key, parent FROM sessions WHERE parent <> ''")) push(under, r.parent, r.key);
    const below = (key: string): number => (under.get(key) ?? []).reduce((n, child) => n + 1 + below(child), 0);
    const model = this.db.prepare("SELECT model FROM events WHERE session = ? AND model <> 'Unknown' GROUP BY model ORDER BY sum(output) DESC, model LIMIT 1");
    const led = this.one<{ session: string; workstream: string }>(
      `SELECT d.session, p.workstream FROM team_runs r JOIN work_designations d ON d.id = r.leader JOIN team_plans p ON p.run = r.id AND p.state = 'approved'
        WHERE r.project = ? AND r.state <> 'ended'`,
      scene.project,
    );
    const said = new Map<string, OrganizedSession["progress"]>();
    for (const n of this.all<{ session: string; task: string; at: number; text: string | null; report: string | null }>(
      `SELECT c.session, c.task, n.at, n.text, n.report FROM work_claim_notes n JOIN work_claims c ON c.id = n.claim
        WHERE c.project = ? AND (n.text IS NOT NULL OR n.report IS NOT NULL) ORDER BY n.at, n.claim, n.seq`,
      scene.project,
    )) {
      const text = storedProgressReport(n.report)?.summary ?? n.text;
      if (text && !hidden.has(n.task)) said.set(n.session, { at: n.at, text: clip(text, ORGANIZE_LIMITS.progress) });
    }
    const blockers = new Map(
      this.all<{ session: string; task: string; blocker: string | null }>(
        "SELECT session, task, blocker FROM work_claims WHERE project = ? AND state = 'active' AND progress = 'blocked'",
        scene.project,
      )
        .filter((b) => !hidden.has(b.task))
        .map((b) => [b.session, b.blocker ?? "Blocked"]),
    );
    return sessions.map((s) => {
      const integration = this.deps.integrations.get(s.agent);
      if (!can.has(s.agent)) can.set(s.agent, this.can(integration));
      const at = this.shown(scene, s);
      const automatic = at.source === "automatic" ? scene.places.get(s.key) : undefined;
      const primary = at.stream && scene.streams.has(at.stream) ? at.stream : null;
      const words = scene.purposes.get(s.key) ?? {};
      const by = words.session?.purpose ? "session" : words.lead?.purpose ? "lead" : null;
      const also = new Map<string, OrganizedSession["also"][number]["as"]>();
      const part = (stream: string | null, as: OrganizedSession["also"][number]["as"]) => {
        if (stream && stream !== primary && scene.streams.get(stream)?.active && !also.has(stream)) also.set(stream, as);
      };
      if (led?.session === s.key) part(led.workstream, "lead");
      for (const r of roles.get(s.key) ?? []) part(r.workstream, r.leads ? "lead" : "part");
      for (const r of scene.reviewed.get(s.key) ?? []) if (!hidden.has(r.task)) part(r.stream, "review");
      for (const w of scene.worked.get(s.key) ?? []) if (!hidden.has(w.task)) part(w.stream, "work");
      for (const task of scene.offered.get(s.key) ?? []) if (!hidden.has(task)) part(scene.tasks.get(task)?.stream ?? null, "part");
      for (const id of JSON.parse(words.session?.also ?? "[]") as string[]) part(id, "part");
      const live = scene.live.get(s.key) ?? [];
      const now: Array<{ task: string; as: OrganizedSession["tasks"][number]["as"] }> = [...live];
      const more = (tasks: readonly string[] | undefined, as: "work" | "offer") => {
        for (const task of tasks ?? []) if (!now.some((w) => w.task === task)) now.push({ task, as });
      };
      more(scene.offered.get(s.key), "offer");
      more(scene.assigned.get(s.key), "work");
      return {
        session: s.key,
        agent: s.agent,
        title: s.title,
        model: s.listed?.model ?? (model.get(s.key) as { model: string } | undefined)?.model ?? null,
        ...(s.listed ? { state: s.listed.state, reachable: s.listed.reachable } : (this.presence?.(s) ?? { state: "closed" as const, reachable: false })),
        updatedAt: s.updatedAt,
        children: below(s.key),
        can: can.get(s.agent) as SessionAbility[],
        purpose: by ? (words[by] as Purpose).purpose : null,
        purposeBy: by,
        place: {
          workstream: primary,
          by: automatic
            ? automatic.ground
            : at.source === "choice"
              ? "owner"
              : at.source === "match"
                ? "checkout"
                : at.source === "work" && primary
                  ? "work"
                  : null,
          why: automatic?.why || null,
          at: automatic?.placed_at ?? scene.choices.get(s.key)?.at ?? null,
          id: automatic?.id ?? null,
        },
        also: [...also].map(([workstream, as]) => ({ workstream, as })),
        roles: (roles.get(s.key) ?? []).map(({ role, label, workstream }) => ({ role, label, workstream })),
        tasks: now
          .filter((w) => !hidden.has(w.task))
          .map((w) => {
            const task = scene.tasks.get(w.task) as Task;
            return { id: w.task, title: task.record.title, workstream: task.stream, as: w.as, column: task.column };
          }),
        progress: said.get(s.key) ?? null,
        blocker: blockers.get(s.key) ?? null,
        pendingReviews: live.filter((w) => w.as === "review" && !hidden.has(w.task)).length,
      };
    });
  }

  // ---- storage ----

  private revision = () => this.one<{ revision: number }>("SELECT revision FROM organize_revision")?.revision ?? 0;
  private bump = () => this.run("UPDATE organize_revision SET revision = revision + 1");

  private reading<T>(read: () => T): T {
    this.db.exec("BEGIN");
    try {
      return read();
    } finally {
      this.db.exec("COMMIT");
    }
  }

  /** One write of its own, whole or not at all. Open pages are told after the commit, and only when something changed. */
  private writing<T>(write: () => T, tells = true): T {
    this.db.exec("BEGIN IMMEDIATE");
    let result: T;
    let changed = false;
    try {
      const before = this.revision();
      result = write();
      changed = this.revision() !== before;
      this.db.exec("COMMIT");
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      if (error instanceof WorkstreamError) throw new ClaimError(error.code, error.message);
      throw error;
    }
    if (changed && tells) this.deps.onChange?.();
    return result;
  }

  private one<T = unknown>(sql: string, ...params: Array<string | number | null>): T | undefined {
    return this.db.prepare(sql).get(...params) as unknown as T | undefined;
  }
  private all<T>(sql: string, ...params: Array<string | number | null>): T[] {
    return this.db.prepare(sql).all(...params) as unknown as T[];
  }
  private run(sql: string, ...params: Array<string | number | null>) {
    this.db.prepare(sql).run(...params);
  }
}

interface Visibility {
  /** Tasks whose holder the leader isn't told. */
  anonymous: ReadonlySet<string>;
  shows(session: Known): boolean;
}
const NOTHING: Evidence = { name: null, worked: [], reviewed: [], refs: [], purpose: null, beside: null };

// ---- what a call asks for, checked on its own ----

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const only = (value: Record<string, unknown>, ...fields: string[]) => Object.keys(value).every((k) => fields.includes(k) || value[k] === undefined);

/** One line an agent wrote: at most `max` characters, storable as it is. "" for none. */
function line(value: unknown, field: string, max: number): string {
  if (value === undefined || value === null) return "";
  const text = agentText(value, max, true);
  if (text === null) throw invalid(`${field} is one line of at most ${max} characters.`);
  return text.trim();
}
const ident = (value: unknown, field: string) => {
  if (typeof value !== "string" || !value || value.length > 64) throw invalid(`${field} is an id, as the tools show it.`);
  return value;
};

/** Where a session stands in the leader's list: those that need a word first, then the newest. */
type At = [due: number, updatedAt: number, key: string];
const listOrder = (a: At, b: At) => b[0] - a[0] || b[1] - a[1] || (a[2] < b[2] ? -1 : Number(a[2] > b[2]));

interface Suggestion {
  id: string;
  name: string;
  purpose: string;
  suggested: true;
}
const suggestedPart = (asked: readonly Suggestion[]) =>
  asked.length ? { suggested: asked.slice(0, ORGANIZE_LIMITS.choices).map(({ name, purpose }) => ({ name, purpose })) } : {};

function asked(args: Record<string, unknown>): { entries: Asked[]; merge: Array<{ from: string; into: string }> } {
  const { sessions = [], merge = [] } = args;
  if (!Array.isArray(sessions) || !Array.isArray(merge) || sessions.length + merge.length === 0)
    throw invalid("sessions lists what to say of each session, or merge the workstreams that are one.");
  if (sessions.length > ORGANIZE_LIMITS.batch || merge.length > ORGANIZE_LIMITS.batch) throw invalid(`A call holds at most ${ORGANIZE_LIMITS.batch} of each.`);
  const entries = sessions.map((e): Asked => {
    if (!isObject(e) || !only(e, "session", "purpose", "workstream", "also")) throw invalid("Each entry has a session, a purpose, a workstream and also.");
    if (e.session !== undefined && (typeof e.session !== "string" || !SESSION_KEY.test(e.session)))
      throw invalid('session is "<agent>:<session id>". Leave it out for your own.');
    const purpose = line(e.purpose, "purpose", ORGANIZE_LIMITS.purpose) || null;
    const also = e.also ?? [];
    if (!Array.isArray(also) || also.length > 10) throw invalid("also lists at most 10 workstreams by id.");
    const w = e.workstream;
    let to: Asked["to"] = null;
    if (w !== undefined && w !== null) {
      if (!isObject(w) || !only(w, "existing", "create") || (w.existing === undefined) === (w.create === undefined))
        throw invalid("workstream names an existing one by id, or one to create.");
      if (w.existing !== undefined) to = { existing: ident(w.existing, "workstream.existing") };
      else {
        if (!isObject(w.create) || !only(w.create, "name", "purpose", "distinct")) throw invalid("workstream.create has a name, a purpose and distinct.");
        const name = line(w.create.name, "workstream.create.name", WORKSTREAM_NAME_LIMIT);
        if (!initiativeKey(name)) throw invalid("workstream.create.name is a plain name.");
        to = { create: { name, purpose: line(w.create.purpose, "workstream.create.purpose", ORGANIZE_LIMITS.purpose), distinct: w.create.distinct === true } };
      }
    }
    if (!purpose && !to && !also.length) throw invalid("Say what the session is for, or name its workstream.");
    return { session: (e.session as string | undefined) ?? null, purpose, also: also.map((id) => ident(id, "also")), to };
  });
  if (new Set(entries.map((e) => e.session)).size !== entries.length) throw invalid("A session is named once in a call.");
  return {
    entries,
    merge: merge.map((m) => {
      if (!isObject(m) || !only(m, "from", "into")) throw invalid("Each merge has from and into.");
      return { from: ident(m.from, "merge.from"), into: ident(m.into, "merge.into") };
    }),
  };
}
