// Internal domain logic, never a route. The relay must enforce its own
// dispatch rate and release deadline before it may advertise these verbs.
import { supportedInitiativeMode } from "./api-types.ts";
import type { InitiativeView, InitiativeReply } from "./api-types.ts";
import { createHash } from "node:crypto";
import type { Grant, Grants } from "./messaging/grants.ts";
import { type Integrations, toolAllowed } from "./messaging/integration.ts";
import { sessionKey, meetsTrust } from "./messaging/principal.ts";
import { AuditLog } from "./messaging/audit.ts";
import { type DiscoveryAdmission, type InitiativeDiscovery, opaque } from "./initiative-discovery.ts";
import { initiativeKey } from "./initiative-names.ts";
import type { InitiativeLedger } from "./initiative-ledger.ts";

type Verb = "propose" | "join";
type Operation = { discovery: string; candidate?: string };
type Caller = { grant: Grant; admit: () => Promise<DiscoveryAdmission | null> };
type Association = Pick<Pending, "receipt" | "incarnation" | "provider" | "integration" | "session" | "revision"> & {
  stream: string;
  origin: "owner" | "join";
};
interface Checks {
  grants: Pick<Grants, "active">;
  registry: Pick<Integrations, "get">;
  // Final synchronous guards. Never resolve a provider or wait inside the write.
  current: (grant: Grant, a: DiscoveryAdmission) => boolean;
  generation: (session: string) => string | null;
  // No owner overrides, uncertain checkout, native descendants, ambiguous role,
  // active conflicts or unverified session continuity.
  standing: (session: string, incarnation: string) => "available" | "blocked" | "lost";
}
type Pending = {
  receipt: string;
  session: string;
  integration: string;
  provider: string;
  incarnation: string;
  label: string;
  stream: string | null;
  policy: number;
  expires: number;
  revision: number;
  normalized: string;
};
/** How long the owner may confirm what a preview showed. */
const CONFIRMATION_MS = 5 * 60_000;
/** How long a proposal waits for the owner's decision. */
const PROPOSAL_MS = 24 * 60 * 60_000;
const handle = (v: unknown): v is string => typeof v === "string" && /^[\w-]{43}$/.test(v);
const response = (code: "REFUSED_" | "CONFLICT" | "RECEIVED" | "RETRY___", receipt = opaque()) => {
  const json = JSON.stringify({ code, receipt });
  return json + " ".repeat(256 - Buffer.byteLength(json));
};
const stale = () => new Error("Initiative evidence changed. Refresh the decision.");
const owner = { kind: "user" } as const;
function parse(verb: Verb, args: unknown): Operation | null {
  if (!args || typeof args !== "object" || Array.isArray(args) || !["join", "propose"].includes(verb)) return null;
  const { discovery, candidate } = args as Operation;
  if (
    !Object.hasOwn(args, "discovery") ||
    !handle(discovery) ||
    (verb === "join" && !handle(candidate)) ||
    Object.keys(args).some((k) => k !== "discovery" && k !== "candidate") ||
    (Object.hasOwn(args, "candidate") && !handle(candidate))
  )
    return null;
  return { discovery, candidate };
}
export class InitiativeIntake {
  private readonly ledger: InitiativeLedger;
  private readonly core: InitiativeDiscovery;
  private readonly checks: Checks;
  private readonly audit: AuditLog;
  // Original grants are never serialized. A restart cannot confer approval.
  private readonly choices = new Map<string, { receipt: string; expected: number; redirect?: string; until: number }>();
  private readonly callers = new Map<string, Caller & { anchor: string }>();
  constructor(ledger: InitiativeLedger, core: InitiativeDiscovery, checks: Checks) {
    this.ledger = ledger;
    this.core = core;
    this.checks = checks;
    this.audit = new AuditLog(ledger.db);
  }
  private get db() {
    return this.ledger.db;
  }
  private scope(g: Grant, a: DiscoveryAdmission | null, verb: Verb | "display") {
    if (
      a?.eligible !== true ||
      a.schema !== "initiative/1" ||
      a.session !== sessionKey(g.principal) ||
      a.integration !== g.integration ||
      a.current.agent !== g.principal.agent ||
      a.current.sessionId !== g.principal.sessionId ||
      !meetsTrust(g.principal.trust, "corroborated") ||
      !meetsTrust(a.current.trust, "corroborated") ||
      !["ask", "allow"].includes(a.participation) ||
      !this.checks.grants.active(g) ||
      !a.standing ||
      this.checks.generation(a.session) !== a.standing ||
      !this.checks.current(g, a)
    )
      return null;
    const integration = this.checks.registry.get(g.integration);
    if (!integration || integration.billing?.provider !== a.provider) return null;
    for (const i of [integration, this.checks.registry.get(g.principal.agent)]) {
      if (!toolAllowed(i, "discover_initiative") || (verb !== "display" && !toolAllowed(i, verb + "_initiative"))) return null;
    }
    const root = this.db.prepare("SELECT root FROM initiative_roots WHERE incarnation=? AND policy=? AND mode=?").get(a.incarnation, a.policy, a.mode);
    return root && supportedInitiativeMode(a.mode) && (verb !== "join" || a.mode === "auto-join") ? String(root.root) : null;
  }
  private free(a: DiscoveryAdmission, proposal?: string, deciding = false) {
    const key = a.session;
    if (!deciding) {
      const pending =
        proposal === undefined
          ? this.db.prepare("SELECT 1 FROM initiative_proposals WHERE session=? AND state='pending'").get(key)
          : this.db.prepare("SELECT 1 FROM initiative_proposals WHERE session=? AND state='pending' AND normalized=?").get(key, proposal);
      if (pending) return false;
    }
    return (
      this.ledger.writer.initiativeAvailable(key) &&
      this.checks.standing(key, a.incarnation) === "available" &&
      !this.db
        .prepare(`SELECT 1 FROM initiative_suppression WHERE session=? AND incarnation=? AND suppressed=1
 UNION ALL SELECT 1 FROM initiative_associations WHERE session=? AND ended IS NULL
 UNION ALL SELECT 1 FROM work_claims WHERE session=? AND state='active'
 UNION ALL SELECT 1 FROM work_reviews WHERE session=? AND state='active'`)
        .get(key, a.incarnation, key, key, key)
    );
  }
  private associate(a: DiscoveryAdmission, receipt: string, stream: string, revision: number, origin: "owner" | "join") {
    this.db
      .prepare("INSERT INTO initiative_associations(receipt,incarnation,session,integration,provider,policy,stream,origin,revision) VALUES(?,?,?,?,?,?,?,?,?)")
      .run(receipt, a.incarnation, a.session, a.integration, a.provider, a.policy, stream, origin, revision);
  }
  private exact(a: DiscoveryAdmission, key: string, stream: string) {
    const row = this.db
      .prepare(`SELECT m.stream FROM workstream_initiative_names n JOIN workstream_initiative_members m USING(incarnation,normalized)
 JOIN workstreams w ON w.id=m.stream WHERE n.incarnation=? AND n.normalized=? AND n.ambiguous=0 AND m.alias=0 AND w.state='active' AND m.spelling=w.name`)
      .get(a.incarnation, key);
    return row?.stream === stream;
  }
  async submit(c: Caller, verb: Verb, request: string, raw: unknown) {
    const op = parse(verb, raw);
    if (!op || typeof request !== "string" || !/^[\w-]{1,80}$/.test(request)) return response("REFUSED_");
    const g = c.grant;
    const actor = JSON.stringify([g.principal.agent, g.principal.sessionId, g.integration]);
    const digest = createHash("sha256")
      .update(JSON.stringify([verb, op]))
      .digest("hex");
    const lookup = () => this.db.prepare("SELECT digest,receipt FROM initiative_intake WHERE actor=? AND request=?").get(actor, request);
    try {
      lookup();
      const a = await c.admit();
      if (!a || !this.scope(g, a, verb)) return response("REFUSED_");
      const publication = this.ledger.policy(a);
      if (!publication || publication.policy !== a.policy || publication.mode !== a.mode) return response("REFUSED_");
      let pending: string | undefined;
      const result = this.ledger.writer.initiativeWrite(null, (revision, at) => {
        const root = this.scope(g, a, verb);
        if (!root) return { changed: false, value: response("REFUSED_") };
        const previous = lookup();
        if (previous) return { changed: false, value: previous.digest === digest ? response("RECEIVED", String(previous.receipt)) : response("CONFLICT") };
        const entry = this.core.resolve(g, a, op.discovery, op.candidate);
        const stream = entry?.target?.stream ?? null;
        const receipt = opaque();
        let outcome = "withheld";
        if (
          entry &&
          entry.observed === revision - 1 &&
          publication.publication === a.publication &&
          a.observed === revision - 1 &&
          this.free(a, verb === "propose" ? entry.key : undefined)
        ) {
          if (verb === "propose") outcome = "pending";
          if (verb === "join" && stream && entry.uniqueExact && this.exact(a, entry.key, stream)) outcome = "joined";
        }
        this.db.prepare("INSERT INTO initiative_intake VALUES(?,?,?,?,?,?,?,?)").run(actor, request, digest, receipt, a.incarnation, verb, outcome, at);
        if (outcome === "pending" && entry) {
          pending = receipt;
          this.db
            .prepare("INSERT INTO initiative_proposals VALUES(?,?,?,?,?,?,?,?,?,'pending',?,?)")
            .run(receipt, a.incarnation, a.session, a.integration, a.provider, a.policy, entry.label, entry.key, stream, at + PROPOSAL_MS, revision);
        } else if (outcome === "joined" && stream) {
          pending = receipt;
          this.associate(a, receipt, stream, revision, "join");
        }
        this.audit.record(g.principal, "initiative-" + verb, receipt, outcome, String(revision), at);
        return { changed: true, value: response("RECEIVED", receipt) };
      });
      if (pending) this.callers.set(pending, { ...c, anchor: a.standing });
      return result;
    } catch {
      return response("RETRY___");
    }
  }
  private lost(p: Pending, a: DiscoveryAdmission | null, now: number) {
    const caller = this.callers.get(p.receipt);
    return (
      !caller ||
      !this.checks.grants.active(caller.grant) ||
      this.checks.standing(p.session, p.incarnation) === "lost" ||
      p.expires <= now ||
      (!!a &&
        (a.incarnation !== p.incarnation ||
          a.standing !== caller.anchor ||
          a.integration !== p.integration ||
          a.session !== p.session ||
          a.provider !== p.provider))
    );
  }
  // Explicit maintenance only. A missing reading is not evidence of loss. Missing grants after
  // restart expire rather than adopting a later connection with the same id.
  async sweep(now = Date.now()) {
    for (const id of this.callers.keys())
      if (!this.pending(id) && !this.live(id)) {
        this.callers.delete(id);
        this.gaps.delete(id);
      }
    for (const p of this.db.prepare("SELECT * FROM initiative_proposals WHERE state='pending'").all() as unknown as Pending[]) {
      const a = await this.admit(p.receipt);
      if (!this.lost(p, a, now)) continue;
      this.ledger.writer.initiativeWrite(null, (revision, at) => {
        if (!this.pending(p.receipt)) return { changed: false, value: false };
        this.db.prepare("UPDATE initiative_proposals SET state='expired',revision=? WHERE receipt=?").run(revision, p.receipt);
        this.audit.record({ kind: "system", component: "initiatives" }, "initiative-expired", p.receipt, "expired", String(revision), at);
        return { changed: true, value: true };
      });
      this.callers.delete(p.receipt);
    }
  }
  pending(receipt: string) {
    return this.db.prepare("SELECT * FROM initiative_proposals WHERE receipt=? AND state='pending'").get(receipt) as unknown as Pending | undefined;
  }
  private suppress(incarnation: string, session: string, revision: number) {
    this.db
      .prepare("INSERT INTO initiative_suppression VALUES(?,?,?,1) ON CONFLICT(incarnation,session) DO UPDATE SET suppressed=1,revision=excluded.revision")
      .run(incarnation, session, revision);
  }
  private conflicts(p: Pending, target: string | null) {
    const conflicts: string[] = [];
    if (!this.ledger.writer.initiativeAvailable(p.session) || this.checks.standing(p.session, p.incarnation) !== "available")
      conflicts.push("Session placement or eligibility needs review.");
    if (target === null && this.db.prepare("SELECT 1 FROM workstream_initiative_names WHERE incarnation=? AND normalized=?").get(p.incarnation, p.normalized))
      conflicts.push("This name is reserved. Choose another active workstream.");
    if (
      this.db
        .prepare("SELECT 1 FROM work_claims WHERE session=? AND state='active' UNION ALL SELECT 1 FROM work_reviews WHERE session=? AND state='active'")
        .get(p.session, p.session)
    )
      conflicts.push("The session has active work.");
    return conflicts;
  }
  preview(receipt: string, expected: number, redirect?: string) {
    const p = this.pending(receipt);
    if (!p || this.ledger.writer.initiativeRevision() !== expected || p.expires <= Date.now()) throw stale();
    const verified = this.db.prepare("SELECT root FROM initiative_roots WHERE incarnation=? AND mode<>'off'").get(p.incarnation);
    if (!verified) throw stale();
    const target = redirect ?? p.stream;
    const name =
      target === null ? p.label : this.db.prepare("SELECT name FROM workstreams WHERE id=? AND project=? AND state='active'").get(target, verified.root)?.name;
    if (!name) throw stale();
    // Explicit owner choices bind an ID. A shared name warrants a warning,
    // but only the separate creation conflict should prevent approval.
    const key = target === null ? null : initiativeKey(name);
    const ambiguous =
      key && this.db.prepare("SELECT 1 FROM workstream_initiative_names WHERE incarnation=? AND normalized=? AND ambiguous=1").get(p.incarnation, key);
    const token = opaque();
    for (const [id, row] of this.choices) if (row.until <= Date.now()) this.choices.delete(id);
    if (this.choices.size >= 100) throw stale();
    this.choices.set(token, { receipt, expected, redirect, until: Date.now() + CONFIRMATION_MS });
    return {
      token,
      session: p.session,
      provider: p.provider,
      project: verified.root,
      stream: target,
      name,
      creating: target === null,
      requested: p.label,
      evidence: redirect ? "Owner redirect" : target ? "Published exact match" : "Proposed name",
      conflicts: this.conflicts(p, target),
      ...(ambiguous ? { destinationWarning: "This name matches multiple current or historical entries. Check the workstream ID before approving." } : {}),
      unchanged: "No task assignment, checkout binding, owner pin, messaging permission or execution approval changes.",

      expires: p.expires,
    };
  }
  async decide(token: string, choice: "approve" | "decline") {
    const decision = this.choices.get(token);
    this.choices.delete(token);
    if (!decision || decision.until <= Date.now()) throw stale();
    const { receipt, expected, redirect } = decision;
    const original = this.pending(receipt);
    if (!original || !["approve", "decline"].includes(choice)) throw stale();
    const caller = this.callers.get(receipt);
    const a = await this.admit(receipt);
    const verified = a && this.ledger.policy(a);
    const result = this.ledger.writer.initiativeWrite(expected, (revision, at, createStream) => {
      const p = this.pending(receipt);
      if (!p || p.revision !== original.revision) throw stale();
      const root = caller && this.scope(caller.grant, a, "propose");
      let state = "expired";
      if (decision.until <= at) throw stale();
      if (!this.lost(p, a, at)) {
        if (!a || !root || !verified || verified.policy !== p.policy || a.policy !== p.policy || a.observed !== expected) throw stale();
        if (choice === "decline") {
          this.suppress(p.incarnation, p.session, revision);
          state = "declined";
        } else {
          if (!this.free(a, undefined, true)) throw stale();
          const stream = redirect ?? p.stream;
          if (stream === null) {
            if (this.db.prepare("SELECT 1 FROM workstream_initiative_names WHERE incarnation=? AND normalized=?").get(p.incarnation, p.normalized))
              throw stale();
          } else if (!this.db.prepare("SELECT 1 FROM workstreams WHERE project=? AND id=? AND state='active'").get(root, stream)) throw stale();
          this.associate(a, receipt, stream ?? createStream(root, p.label), revision, "owner");
          state = "approved";
        }
      }
      if (state !== "expired")
        this.db
          .prepare("UPDATE initiative_proposals SET state='superseded',revision=? WHERE session=? AND state='pending' AND receipt<>?")
          .run(revision, p.session, receipt);
      this.db.prepare("UPDATE initiative_proposals SET state=?,revision=? WHERE receipt=?").run(state, revision, receipt);
      this.audit.record(owner, "initiative-decision", receipt, state, String(revision), at);
      return { changed: true, value: state };
    });
    if (result !== "approved") this.callers.delete(receipt);
    return result;
  }

  // Read only by the owner's workspace. A gap is sticky even if later polls
  // succeed. A process restart destroys the grants, never just the gap latch.
  private readonly gaps = new Set<string>();
  private live(receipt: string) {
    return this.db.prepare("SELECT * FROM initiative_associations WHERE receipt=? AND ended IS NULL").get(receipt) as unknown as Association | undefined;
  }
  private retire(row: Association, reason: string) {
    this.ledger.writer.initiativeWrite(null, (revision, at) => {
      if (!this.live(row.receipt)) return { changed: false, value: false };
      this.db.prepare("UPDATE initiative_associations SET ended=?, ended_at=? WHERE receipt=?").run(reason, revision, row.receipt);
      this.audit.record({ kind: "system", component: "initiatives" }, "initiative-retired", row.receipt, reason, String(revision), at);
      return { changed: true, value: true };
    });
    this.callers.delete(row.receipt);
    this.gaps.delete(row.receipt);
  }
  private async admit(receipt: string) {
    const caller = this.callers.get(receipt);
    try {
      return (await caller?.admit()) ?? null;
    } catch {
      return null;
    }
  }
  private display(row: Association, a: DiscoveryAdmission | null) {
    const caller = this.callers.get(row.receipt);
    if (
      !caller ||
      !a ||
      a.incarnation !== row.incarnation ||
      a.provider !== row.provider ||
      a.session !== row.session ||
      a.integration !== row.integration ||
      !this.ledger.writer.initiativeAvailable(row.session) ||
      this.checks.standing(row.session, row.incarnation) !== "available"
    )
      return null;
    const root = this.scope(caller.grant, a, "display");
    if (
      !root ||
      !this.db.prepare("SELECT 1 FROM workstreams WHERE id=? AND project=? AND state='active'").get(row.stream, root) ||
      this.db.prepare("SELECT 1 FROM initiative_suppression WHERE incarnation=? AND session=? AND suppressed=1").get(row.incarnation, row.session)
    )
      return null;
    return root;
  }
  async maintain() {
    await this.sweep();
    await this.project(true);
  }
  async observe() {
    return this.project(false);
  }
  private async project(maintenance: boolean) {
    const revision = this.ledger.writer.initiativeRevision();
    const rows = this.db.prepare("SELECT * FROM initiative_associations WHERE ended IS NULL").all() as unknown as Association[];
    const observed = new Map<string, DiscoveryAdmission | null>();
    for (const row of rows) {
      const a = await this.admit(row.receipt);
      const caller = this.callers.get(row.receipt);
      if (
        !caller ||
        !this.checks.grants.active(caller.grant) ||
        this.checks.standing(row.session, row.incarnation) === "lost" ||
        (a && a.incarnation !== row.incarnation)
      ) {
        // A confirmed termination irreversibly severs the original grant.
        // A read never writes. Maintenance records the loss and suppression.
        this.callers.delete(row.receipt);
        this.gaps.delete(row.receipt);
        if (maintenance) this.retire(row, "lost");
        continue;
      }
      if (!a?.eligible || !this.checks.current(caller.grant, a) || a.standing !== caller.anchor || !this.ledger.policy(a)) this.gaps.add(row.receipt);
      observed.set(row.receipt, a);
    }
    const associations = [];
    for (const row of rows) {
      if (!this.live(row.receipt)) continue;
      const project = this.display(row, observed.get(row.receipt) ?? null);
      if (!project || this.gaps.has(row.receipt)) continue;
      associations.push({ session: row.session, stream: row.stream, project, origin: row.origin });
    }
    if (!maintenance && revision !== this.ledger.writer.initiativeRevision()) throw stale();
    return { revision, associations };
  }

  // Called only through the authenticated Workbench. Skip any partial read if
  // a different window commits between evidence collection and the W1 read.
  async inbox(): Promise<InitiativeView> {
    const view = await this.observe();
    const items = this.db
      .prepare(`SELECT i.receipt, r.root project,coalesce(p.session,a.session) session,coalesce(p.provider,a.provider) provider,
 coalesce(w.name,p.label) name,coalesce(a.stream,p.stream) stream,
 coalesce(a.ended,CASE WHEN a.receipt IS NOT NULL THEN 'associated' END,p.state) state,
 coalesce(a.origin,'proposal') origin,p.expires,coalesce(s.suppressed,0) suppressed
 FROM initiative_intake i JOIN initiative_incarnations r USING(incarnation)
 LEFT JOIN initiative_associations a USING(receipt) LEFT JOIN initiative_proposals p USING(receipt)
 LEFT JOIN workstreams w ON w.id=coalesce(a.stream,p.stream)
 LEFT JOIN initiative_suppression s ON s.incarnation=i.incarnation AND s.session=coalesce(a.session,p.session)
 WHERE p.receipt IS NOT NULL OR a.receipt IS NOT NULL ORDER BY i.rowid DESC`)
      .all();
    if (this.ledger.writer.initiativeRevision() !== view.revision) throw stale();
    return {
      ...view,
      settings: this.ledger.settings(),
      items: items.map((r) => ({
        receipt: String(r.receipt),
        project: String(r.project),
        session: String(r.session),
        provider: String(r.provider),
        name: String(r.name),
        stream: r.stream === null ? null : String(r.stream),
        state: String(r.state),
        origin: String(r.origin),
        expires: r.expires === null ? null : Number(r.expires),
        suppressed: r.suppressed === 1,
        gap: this.gaps.has(String(r.receipt)),
      })),
    };
  }
  settings(body: Record<string, unknown>) {
    return this.ledger.ownerSettings(body);
  }
  async ownerRequest(body: Record<string, unknown>): Promise<InitiativeReply> {
    const { action, token, receipt, expected, redirect } = body;
    const only = (...allowed: string[]) => Object.keys(body).every((k) => allowed.includes(k));
    if (action === "approve" || action === "decline" || action === "confirm") {
      if (!handle(token) || !only("action", "token")) throw stale();
      return { state: action === "confirm" ? await this.change(token) : await this.decide(token, action) };
    }
    if (!handle(receipt) || typeof expected !== "number" || !Number.isSafeInteger(expected)) throw stale();
    if (action === "preview" && only("action", "receipt", "expected", "redirect") && (redirect === undefined || typeof redirect === "string")) {
      const preview = this.preview(receipt, expected, redirect);
      if (typeof preview.project !== "string" || typeof preview.name !== "string") throw stale();
      return { ...preview, project: preview.project, name: preview.name, action };
    }
    if ((action === "detach" || action === "reset" || action === "revalidate") && only("action", "receipt", "expected")) {
      const preview = this.previewChange(receipt, expected, action);
      if (typeof preview.project !== "string" || typeof preview.session !== "string") throw stale();
      return { ...preview, project: preview.project, session: preview.session };
    }
    throw stale();
  }
  private readonly changes = new Map<string, { receipt: string; expected: number; action: "detach" | "reset" | "revalidate"; until: number }>();
  previewChange(receipt: string, expected: number, action: "detach" | "reset" | "revalidate") {
    if (this.ledger.writer.initiativeRevision() !== expected || !["detach", "reset", "revalidate"].includes(action)) throw stale();
    const live = this.live(receipt);
    const subject =
      action === "reset"
        ? this.db
            .prepare(`SELECT incarnation,session FROM initiative_associations WHERE receipt=? AND ended IS NOT NULL
 UNION SELECT incarnation,session FROM initiative_proposals WHERE receipt=? AND state='declined'`)
            .get(receipt, receipt)
        : live;
    if (!subject || (action === "revalidate" && !this.gaps.has(receipt))) throw stale();
    const { session, incarnation } = subject;
    const project = this.db.prepare("SELECT root FROM initiative_incarnations WHERE incarnation=?").get(incarnation);
    if (
      !project ||
      (action === "reset" &&
        !this.db.prepare("SELECT 1 FROM initiative_suppression WHERE incarnation=? AND session=? AND suppressed=1").get(incarnation, session))
    )
      throw stale();
    for (const [id, entry] of this.changes) if (entry.until <= Date.now()) this.changes.delete(id);
    if (this.changes.size >= 100) throw stale();
    const token = opaque();
    this.changes.set(token, { receipt, action, expected, until: Date.now() + CONFIRMATION_MS });
    return { token, action, session, project: project.root, stream: live?.stream ?? null };
  }
  async change(token: string) {
    const edit = this.changes.get(token);
    this.changes.delete(token);
    if (!edit || edit.until <= Date.now()) throw stale();
    const { receipt, action, expected } = edit;
    const a = action === "revalidate" ? await this.admit(receipt) : null;
    if (action === "revalidate" && (!a || a.observed !== expected || !this.ledger.policy(a))) throw stale();
    const value = this.ledger.writer.initiativeWrite(expected, (revision, at) => {
      if (edit.until <= at) throw stale();
      const row = this.live(receipt);
      if (action === "reset") {
        const result = this.db
          .prepare(`UPDATE initiative_suppression SET suppressed=0,revision=? WHERE suppressed=1 AND (incarnation,session) IN (
 SELECT incarnation,session FROM initiative_associations WHERE receipt=? AND ended IS NOT NULL
 UNION SELECT incarnation,session FROM initiative_proposals WHERE receipt=? AND state='declined')`)
          .run(revision, receipt, receipt);
        if (result.changes !== 1) throw stale();
      } else if (!row) throw stale();
      else if (action === "detach") {
        this.db.prepare("UPDATE initiative_associations SET ended='detached',ended_at=? WHERE receipt=?").run(revision, receipt);
      } else if (!a || !this.gaps.has(receipt) || !this.display(row, a)) throw stale();
      this.audit.record(owner, "initiative-" + action, receipt, "applied", String(revision), at);
      return { changed: true, value: action };
    });
    if (action === "revalidate" && a) this.callers.get(receipt)!.anchor = a.standing;
    else this.callers.delete(receipt);
    this.gaps.delete(receipt);
    return value;
  }
}
