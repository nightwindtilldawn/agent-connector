// Owner-only first-contact exceptions. The message guard reads the same ledger and
// transaction as project authorization. A failed identity probe never authorizes or revokes.
import { randomUUID } from "node:crypto";
import { execFile, spawnSync } from "node:child_process";
import { statSync } from "node:fs";
import { join, parse } from "node:path";
import type { Db } from "../db.ts";
import { AuditLog } from "./audit.ts";
import type { ProjectRef, Projects } from "./projects.ts";
import type { ContactPreview, ContactScope, ProjectConsent } from "./workbench-types.ts";

export function contactWrite<T>(db: Db, fn: () => T): T {
  db.exec("SAVEPOINT contact_edit");
  try {
    const value = fn();
    db.exec("RELEASE contact_edit");
    return value;
  } catch (e) {
    db.exec("ROLLBACK TO contact_edit; RELEASE contact_edit");
    throw e;
  }
}

// Node's Windows statfs reports no filesystem type. Qualify the local fixed
// drive once per volume. File and volume identity are still read for every use.
const volumes = new Set<string>();
function directory(path: string) {
  try {
    const stat = statSync(path, { bigint: true });
    if (!stat.isDirectory() || !stat.dev || !stat.ino || stat.birthtimeNs <= 0n) return null;
    const drive = parse(path).root;
    if (process.platform !== "win32" || !/^[A-Z]:\\$/i.test(drive) || statSync(drive, { bigint: true }).dev !== stat.dev) return null;
    return { drive, key: drive + stat.dev, id: [stat.dev, stat.ino, stat.birthtimeNs].join("/") };
  } catch {
    return null;
  }
}

function driveCheck(drive: string) {
  const ps = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const args = [
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    "$d=[System.IO.DriveInfo]::new($env:AC_VOLUME); if ($d.DriveType -eq 'Fixed' -and $d.DriveFormat -eq 'NTFS') { 'supported' }",
  ];
  const options = { windowsHide: true, encoding: "utf8" as const, env: { ...process.env, AC_VOLUME: drive } };
  return { ps, args, options };
}

export function directoryId(path: string, qualify = true): string | null {
  const entry = directory(path);
  if (!entry || volumes.has(entry.key)) return entry?.id ?? null;
  if (!qualify) return null;
  try {
    const { ps, args, options } = driveCheck(entry.drive);
    const probe = spawnSync(ps, args, { ...options, timeout: 3000 });
    if (probe.error || probe.status !== 0 || probe.stdout.trim() !== "supported" || directory(path)?.id !== entry.id) return null;
    volumes.add(entry.key);
    return entry.id;
  } catch {
    return null;
  }
}

// Native diagnostics run during startup. A cold PowerShell can take longer
// than the engine's entire shutdown deadline. Keep IPC responsive and share
// one cold probe per volume across concurrent passive checks.
type Probe = { controller: AbortController; result: Promise<boolean>; waiting: number };
const pending = new Map<string, Probe>();
export async function diagnosticDirectoryId(path: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const entry = directory(path);
  if (!entry || volumes.has(entry.key)) return entry?.id ?? null;
  const { key, drive, id } = entry;
  let probe = pending.get(key);
  if (!probe) {
    const { ps, args, options } = driveCheck(drive);
    const controller = new AbortController();
    // execFile's callback can report abort before the process exits.
    const result = new Promise<boolean>((resolve) => {
      let supported = false;
      const child = execFile(ps, args, { ...options, timeout: 15000, signal: controller.signal }, (error, stdout) => {
        supported = !error && stdout.trim() === "supported";
      });
      child.once("close", (code) => resolve(code === 0 && supported));
    });
    probe = { controller, result, waiting: 0 };
    pending.set(key, probe);
  }
  probe.waiting++;
  const cancelled = Promise.withResolvers<false>();
  const cancel = () => cancelled.resolve(false);
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    const supported = await Promise.race([probe.result, cancelled.promise]);
    signal?.throwIfAborted();
    if (!supported || directory(path)?.id !== id) return null;
    volumes.add(key);
    return id;
  } finally {
    signal?.removeEventListener("abort", cancel);
    if (!--probe.waiting) {
      pending.delete(key);
      probe.controller.abort();
      await probe.result;
    }
  }
}

type Evidence = ContactScope & { identity: string };
type Grant = ProjectConsent & { identity: string };
const columns = "root,kind,registered_at AS registeredAt,revision,created_at AS createdAt";
/** How long the owner may confirm what a preview showed. */
const CONFIRMATION_MS = 5 * 60_000;
const owner = { kind: "user" } as const;
export class ProjectConsents {
  private db: Db;
  private projects: Projects;
  private audit: AuditLog;
  private identify: (path: string) => string | null;
  private previews = new Map<string, { evidence: Evidence; until: number }>();
  constructor(db: Db, projects: Projects, identify: (path: string) => string | null = (path) => directoryId(path, !db.isTransaction)) {
    this.db = db;
    this.projects = projects;
    this.audit = new AuditLog(db);
    this.identify = identify;
  }
  list(): ProjectConsent[] {
    return this.db.prepare("SELECT " + columns + " FROM agent_contact_consents ORDER BY root,kind").all() as unknown as ProjectConsent[];
  }
  any() {
    return !!this.db.prepare("SELECT 1 FROM agent_contact_consents LIMIT 1").get();
  }
  // Preflight is only a hint. Qualify cold volumes before the write lock,
  // then re-read placement, identity and revision in the admission transaction.
  prepare(workspace: string | null, policy: { enabled: boolean; firstContactApproval: boolean }) {
    if (policy.enabled !== true || policy.firstContactApproval !== true || !workspace || !this.any()) return false;
    const project = this.projects.contactProject(workspace);
    if (!project || !this.find(project.id, project.kind)) return false;
    return this.evidence(project) !== null;
  }
  private find(root: string, kind: string) {
    return this.db.prepare("SELECT " + columns + ",identity FROM agent_contact_consents WHERE root=? AND kind=?").get(root, kind) as unknown as
      | Grant
      | undefined;
  }
  private evidence(project: ProjectRef, directory = this.identify(project.id)): Evidence | null {
    const root = project.id,
      kind = project.kind;
    const registeredAt = kind === "folder" ? this.projects.registered().find((r) => r.root === root)?.createdAt : null;
    if (registeredAt === undefined) return null;
    if (!directory) return null;
    const metadata = kind === "git" ? this.projects.commonDirectory(root) : null;
    const git = metadata && this.identify(metadata);
    if (kind === "git" && !git) return null;
    return { root, kind, registeredAt, identity: JSON.stringify([directory, metadata, git]) };
  }
  private invalidate(grant: Grant, reason: string) {
    this.db.prepare("DELETE FROM agent_contact_consents WHERE revision=?").run(grant.revision);
    this.audit.record(
      reason === "replacement" ? { kind: "system", component: "project-consent" } : owner,
      "contact-consent",
      grant.root,
      "removed",
      JSON.stringify({ kind: grant.kind, revision: grant.revision, registeredAt: grant.registeredAt, reason }),
    );
  }
  unregister(root: string) {
    const grant = this.find(root, "folder");
    if (grant) this.invalidate(grant, "unregister");
    for (const [id, p] of this.previews) if (p.evidence.root === root) this.previews.delete(id);
  }
  private current(project: ProjectRef, grant: Grant): boolean {
    const directory = this.identify(project.id);
    if (!directory) return false;
    const [previous] = JSON.parse(grant.identity);
    if (directory !== previous) {
      this.invalidate(grant, "replacement");
      return false;
    }
    const now = this.evidence(project, directory);
    if (!now) return false;
    if (grant.identity === now.identity && grant.registeredAt === now.registeredAt) return true;
    this.invalidate(grant, "replacement");
    return false;
  }
  // Any mutation starts with fresh placement and a short-lived, single-use owner preview.
  preview(path: string): ContactPreview | null {
    const ref = this.projects.contactProject(path);
    if (!ref) return null;
    const current = this.find(ref.id, ref.kind);
    if (current) {
      this.current(ref, current);
      if (this.find(ref.id, ref.kind)) return null;
    }
    const evidence = this.evidence(ref);
    if (!evidence) return null;
    const confirmation = randomUUID();
    if (this.previews.size >= 64) this.previews.delete(this.previews.keys().next().value!);
    this.previews.set(confirmation, { evidence, until: Date.now() + CONFIRMATION_MS });
    return { root: ref.id, kind: ref.kind, registeredAt: evidence.registeredAt, confirmation };
  }
  add(confirmation: string): boolean {
    const pending = this.previews.get(confirmation);
    this.previews.delete(confirmation);
    if (!pending || pending.until <= Date.now()) return false;
    const { root, kind, registeredAt, identity } = pending.evidence;
    return contactWrite(this.db, () => {
      const ref = this.projects.contactProject(root);
      if (!ref || ref.id !== root || ref.kind !== kind || JSON.stringify(this.evidence(ref)) !== JSON.stringify(pending.evidence) || this.find(root, kind))
        return false;
      const revision = randomUUID();
      this.db
        .prepare("INSERT INTO agent_contact_consents(root,kind,registered_at,identity,revision,created_at) VALUES(?,?,?,?,?,?)")
        .run(root, kind, registeredAt, identity, revision, Date.now());
      this.audit.record(owner, "contact-consent", root, "enabled", JSON.stringify({ kind, registeredAt, revision }));
      for (const [id, p] of this.previews) if (p.evidence.root === root) this.previews.delete(id);
      return true;
    });
  }
  remove(revision: string) {
    return contactWrite(this.db, () => {
      const item = this.db.prepare("SELECT " + columns + ",identity FROM agent_contact_consents WHERE revision=?").get(revision) as unknown as
        | Grant
        | undefined;
      if (!item) return false;
      this.invalidate(item, "owner");
      return true;
    });
  }
  // An opaque grant binding for the existing message journal. Never a pair approval.
  match(a: string | null, b: string | null): string | null {
    if (!a || !b) return null;
    const from = this.projects.contactProject(a),
      to = this.projects.contactProject(b);
    if (!from || from.id !== to?.id || from.kind !== to.kind) return null;
    const grant = this.find(from.id, from.kind);
    if (!grant || !this.current(from, grant)) return null;
    const home = this.projects.contactProject(grant.root);
    if (home?.kind !== grant.kind || home.id !== grant.root) return null;
    return JSON.stringify([grant.kind, grant.root, grant.revision]);
  }
}
