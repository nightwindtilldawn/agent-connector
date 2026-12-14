// Private engine service. The owner adapter supplies verified root evidence,
// qualification and the actual recipient tuples, never an agent argument.
import { randomBytes } from "node:crypto";
import type { Db } from "./db.ts";
import { AuditLog } from "./messaging/audit.ts";
import { backfillNames, initiativeKey } from "./initiative-names.ts";
import type { Recipient, Publication, DiscoveryAdmission } from "./initiative-discovery.ts";

export interface OrganizationWrites {
  initiativeWrite<T>(
    expected: number | null,
    decide: (revision: number, at: number, create: (root: string, name: string) => string) => { value: T; changed: boolean },
  ): T;
  initiativeRevision(): number;
  initiativeAvailable(session: string): boolean;
}
type Mode = DiscoveryAdmission["mode"];
interface OwnerContext {
  verify: (root: string, generation: number) => string | null;
  eligible: (recipient: Recipient) => boolean;
  qualified: (mode: Mode) => boolean;
}
type Edit = { kind: "policy"; mode: Mode } | { kind: "publish"; stream: string; name: string; audience: Recipient[] };
type Root = { root: string; generation: number; incarnation: string | null; policy: number; mode: Mode };
const tuple = (r: Recipient) => JSON.stringify([r.session, r.integration, r.provider, r.incarnation]);
const owner = { kind: "user" } as const;
const stale = () => new Error("Refresh this project and review the current scope.");
export class InitiativeLedger {
  readonly db: Db;
  readonly writer: OrganizationWrites;
  private readonly context: OwnerContext;
  private readonly audit: AuditLog;
  private readonly previews = new Map<string, { root: string; inc: string; revision: number; generation: number; edit: Edit; until: number }>();
  constructor(db: Db, writer: OrganizationWrites, context: OwnerContext) {
    this.db = db;
    this.writer = writer;
    this.context = context;
    this.audit = new AuditLog(db);
  }
  root(root: string): Root {
    return (
      (this.db.prepare("SELECT * FROM initiative_roots WHERE root=?").get(root) as unknown as Root | undefined) ?? {
        root,
        generation: 1,
        incarnation: null,
        policy: 0,
        mode: "off",
      }
    );
  }
  generation(root: string) {
    return this.root(root).generation;
  }
  private verify(root: string, edit: Edit) {
    const previous = this.root(root);
    if (edit.kind === "policy" && edit.mode === "off") return previous.incarnation ?? "";
    const inc = this.context.verify(root, previous.generation);
    if (!inc || (previous.incarnation && previous.incarnation !== inc)) throw stale();
    if (edit.kind === "policy") {
      if (!["suggest", "auto-join", "autonomous"].includes(edit.mode) || !this.context.qualified(edit.mode)) throw stale();
    } else {
      if (
        previous.mode === "off" ||
        !this.context.qualified(previous.mode) ||
        !initiativeKey(edit.name) ||
        !this.db.prepare("SELECT 1 FROM workstreams WHERE id=? AND project=? AND name=? AND state='active'").get(edit.stream, root, edit.name)
      )
        throw stale();
      const recipients = edit.audience;
      if (
        recipients.length > 100 ||
        new Set(recipients.map(tuple)).size !== recipients.length ||
        recipients.some((r) => r.incarnation !== inc || !this.context.eligible(r))
      )
        throw stale();
    }
    return inc;
  }
  preview(root: string, revision: number, request: Edit) {
    if (this.writer.initiativeRevision() !== revision) throw stale();
    const generation = this.generation(root);
    const edit = structuredClone(request);
    const inc = this.verify(root, edit);
    const now = Date.now();
    for (const [id, p] of this.previews) if (p.until <= now) this.previews.delete(id);
    if (this.previews.size >= 100) throw stale();
    const token = randomBytes(32).toString("base64url");
    this.previews.set(token, { root, inc, generation, edit, revision, until: now + 300000 });
    return { token, root, revision, edit: structuredClone(edit), previous: this.root(root).mode };
  }
  confirm(token: string) {
    const p = this.previews.get(token);
    this.previews.delete(token);
    if (!p || p.until <= Date.now()) throw stale();
    const { root, edit, inc } = p;
    if (this.verify(root, edit) !== inc) throw stale();
    return this.writer.initiativeWrite(p.revision, (revision, at) => {
      if (this.generation(root) !== p.generation) throw stale();
      const prior = this.root(root);
      if (edit.kind === "policy") {
        if (prior.mode === edit.mode) throw stale();
        if (edit.mode !== "off") {
          if (!inc || inc.startsWith("unverified:")) throw stale();
          this.db.prepare("INSERT OR IGNORE INTO initiative_incarnations VALUES(?,?,?)").run(inc, root, p.generation);
          if (!this.db.prepare("SELECT 1 FROM initiative_incarnations WHERE incarnation=? AND root=? AND generation=?").get(inc, root, p.generation))
            throw stale();
        }
        this.db
          .prepare(
            "INSERT INTO initiative_roots(root,incarnation,mode,policy) VALUES(?,?,?,?) ON CONFLICT(root) DO UPDATE SET incarnation=excluded.incarnation,mode=excluded.mode,policy=excluded.policy",
          )
          .run(root, inc || null, edit.mode, revision);
        if (edit.mode !== "off") backfillNames(this.db, root);
        this.audit.record(
          owner,
          "initiative-policy",
          root,
          edit.mode,
          JSON.stringify({ old: prior.mode, incarnation: inc, revision, generation: prior.generation }),
          at,
        );
      } else {
        const old = this.db.prepare("SELECT audience FROM initiative_publications WHERE stream=? AND ended IS NULL").get(edit.stream);
        const audience = edit.audience.map(tuple).sort();
        if (!old && !audience.length) throw stale();
        this.db.prepare("UPDATE initiative_publications SET ended=? WHERE stream=? AND ended IS NULL").run(revision, edit.stream);
        if (audience.length)
          this.db
            .prepare("INSERT INTO initiative_publications VALUES(?,?,?,?,?,?,NULL)")
            .run(revision, inc, prior.policy, edit.stream, edit.name, JSON.stringify(audience));
        for (const key of new Set([...audience, ...JSON.parse(String(old?.audience ?? "[]"))])) {
          this.db
            .prepare("INSERT INTO initiative_audience VALUES(?,?) ON CONFLICT(recipient) DO UPDATE SET publication=excluded.publication")
            .run(key, revision);
        }
        this.audit.record(
          owner,
          "initiative-publication",
          edit.stream,
          audience.length ? "published" : "withdrawn",
          JSON.stringify({ revision, incarnation: inc, recipients: audience.length, policy: prior.policy }),
          at,
        );
      }
      return { changed: true, value: revision };
    });
  }
  // A temporarily unavailable proof does not destroy the stored policy.
  observe(root: string) {
    const prior = this.root(root);
    if (!prior.incarnation) return false;
    const actual = this.context.verify(root, prior.generation);
    if (!actual) return null;
    if (actual === prior.incarnation) return false;
    return this.writer.initiativeWrite(null, (revision, at) => {
      const current = this.root(root);
      const fresh = current.policy === prior.policy && current.generation === prior.generation ? actual : null;
      if (!fresh || !current.incarnation || fresh === current.incarnation) return { changed: false, value: false };
      this.db.prepare("UPDATE initiative_roots SET mode='off',incarnation=NULL,generation=generation+1,policy=? WHERE root=?").run(revision, root);
      this.audit.record({ kind: "system", component: "initiatives" }, "initiative-boundary", root, "off", "replacement", at);
      return { changed: true, value: true };
    });
  }
  policy(r: Recipient) {
    const row = this.db.prepare("SELECT * FROM initiative_roots WHERE incarnation=?").get(r.incarnation) as unknown as Root | undefined;
    if (
      !row ||
      row.mode === "off" ||
      !this.context.qualified(row.mode) ||
      !this.context.eligible(r) ||
      this.context.verify(row.root, row.generation) !== r.incarnation
    )
      return null;
    // One is the positive sentinel for no publication. Encode every stored
    // stamp once at this boundary. Neither value leaves the private scope.
    const stamp = this.db.prepare("SELECT publication FROM initiative_audience WHERE recipient=?").get(tuple(r));
    return { schema: "initiative/1" as const, mode: row.mode, policy: row.policy, publication: Number(stamp?.publication ?? 0) + 1 };
  }
  catalog(r: Recipient): Publication[] | null {
    const scope = this.policy(r);
    if (!scope) return null;
    const rows = this.db
      .prepare(`SELECT p.stream,p.spelling FROM initiative_publications p JOIN workstreams w ON w.id=p.stream
 WHERE p.incarnation=? AND p.policy=? AND p.ended IS NULL AND w.state='active' AND w.name=p.spelling AND EXISTS
 (SELECT 1 FROM json_each(p.audience) j WHERE j.value=?) LIMIT 501`)
      .all(r.incarnation, scope.policy, tuple(r));
    return rows.map((row) => ({
      recipient: r,
      policy: scope.policy,
      publication: scope.publication,
      stream: String(row.stream),
      approved: String(row.spelling),
      activeName: String(row.spelling),
    }));
  }
}
