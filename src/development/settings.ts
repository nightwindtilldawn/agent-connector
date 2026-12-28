// Each project's own setting for development coordination: off until the owner turns it on. Only the owner's page writes
// one. The commands in it are the only ones an integration ever runs.
import type { Db } from "../db.ts";
import { AuditLog } from "../messaging/audit.ts";
import { writeTransaction } from "../transaction.ts";
import { type CheckCommand, DEVELOPMENT_MODES, type DevelopmentMode, type DevelopmentSettings, type SettingsView } from "./types.ts";

export class DevelopmentError extends Error {
  readonly code: "invalid" | "stale" | "refused" | "unknown";
  constructor(code: DevelopmentError["code"], message: string) {
    super(message);
    this.code = code;
  }
}

export const DEFAULTS: DevelopmentSettings = { mode: "off", target: null, wake: false, github: false, reruns: 0, corrections: 3, setup: null, checks: [] };
const LIMITS = { checks: 10, command: 500, label: 80, minutes: 120, reruns: 2, corrections: 10 };
/** A branch's name as Git allows it, near enough: never one that reads as an option or a range. */
export const BRANCH_NAME = /^(?![-/.])(?!.*(\.\.|@\{|\/\/|\.lock$|[/.]$))[^\s~^:?*[\]\\\p{Cc}]{1,200}$/u;

const whole = (v: unknown, min: number, max: number, what: string) => {
  if (!Number.isSafeInteger(v) || (v as number) < min || (v as number) > max)
    throw new DevelopmentError("invalid", `${what} is a whole number from ${min} to ${max}.`);
  return v as number;
};
const yes = (v: unknown, what: string) => {
  if (typeof v !== "boolean") throw new DevelopmentError("invalid", `${what} is on or off.`);
  return v;
};
function command(v: unknown): CheckCommand {
  const { id, label, command: line, minutes } = (v ?? {}) as Record<string, unknown>;
  if (typeof id !== "string" || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(id))
    throw new DevelopmentError("invalid", "A check's id has lower-case letters, digits and hyphens.");
  for (const [text, max, what] of [
    [label, LIMITS.label, "label"],
    [line, LIMITS.command, "command"],
  ] as const)
    if (typeof text !== "string" || !text.trim() || text.length > max || /[\r\n\0]/.test(text))
      throw new DevelopmentError("invalid", `A check needs a ${what}: one line of at most ${max} characters.`);
  return { id, label: (label as string).trim(), command: (line as string).trim(), minutes: whole(minutes, 1, LIMITS.minutes, "A check's time in minutes") };
}

export function checkedSettings(input: Record<string, unknown>): DevelopmentSettings {
  const { mode, target, wake, github, reruns, corrections, setup, checks } = input;
  if (!(DEVELOPMENT_MODES as readonly unknown[]).includes(mode)) throw new DevelopmentError("invalid", "The mode is off, observe or coordinate.");
  if (target !== null && (typeof target !== "string" || !BRANCH_NAME.test(target))) throw new DevelopmentError("invalid", "The target is a branch's name.");
  if (!Array.isArray(checks) || checks.length > LIMITS.checks) throw new DevelopmentError("invalid", `At most ${LIMITS.checks} checks.`);
  const listed = checks.map(command);
  if (new Set(listed.map((c) => c.id)).size !== listed.length) throw new DevelopmentError("invalid", "Two checks have the same id.");
  return {
    mode: mode as DevelopmentMode,
    target,
    wake: yes(wake, "Waking sessions"),
    github: yes(github, "GitHub Actions"),
    reruns: whole(reruns, 0, LIMITS.reruns, "The number of reruns"),
    corrections: whole(corrections, 1, LIMITS.corrections, "The number of corrections"),
    setup: setup === null ? null : command(setup),
    checks: listed,
  };
}

export class DevelopmentProjects {
  private readonly db: Db;
  private readonly clock: () => number;
  private readonly onSave: () => void;

  /** `onSave`: right after the owner's change holds, so that what it forbids can end at once. */
  constructor(db: Db, clock: () => number = Date.now, onSave: () => void = () => {}) {
    this.db = db;
    this.clock = clock;
    this.onSave = onSave;
  }

  of(project: string): SettingsView {
    const row = this.db.prepare("SELECT settings, revision FROM development_projects WHERE project = ?").get(project) as
      | { settings: string; revision: number }
      | undefined;
    return { ...DEFAULTS, ...(row && JSON.parse(row.settings)), project, revision: Number(row?.revision ?? 0) };
  }

  /** The projects it is on for. One read, and all a pass does where there is none. */
  on(): string[] {
    return this.db
      .prepare("SELECT project FROM development_projects WHERE mode <> 'off' ORDER BY project")
      .all()
      .map((r) => String(r.project));
  }

  /** Whether the owner lets a finding start a turn there. It is asked again right before each message leaves. */
  wakes(project: string): boolean {
    const { mode, wake } = this.of(project);
    return mode === "coordinate" && wake;
  }

  /** Whether the owner lets the engine ask GitHub about the project. A pass asks this again before each request. */
  asksGithub(project: string): boolean {
    const { mode, github } = this.of(project);
    return mode !== "off" && github;
  }

  /** Whether agents take part in any project. */
  agentsAnywhere(): boolean {
    return !!this.db.prepare("SELECT 1 FROM development_projects WHERE mode = 'coordinate' LIMIT 1").get();
  }

  /** The owner's own change, against the revision they were shown. */
  save(project: unknown, input: unknown, revision: unknown): SettingsView {
    if (typeof project !== "string" || !project.trim() || project.length > 500) throw new DevelopmentError("invalid", "Name the project.");
    if (!input || typeof input !== "object") throw new DevelopmentError("invalid", "The settings are missing.");
    const settings = checkedSettings({ ...DEFAULTS, ...input });
    const saved = writeTransaction(this.db, () => {
      const now = this.of(project);
      if (now.revision !== revision) throw new DevelopmentError("stale", "These settings changed since you opened them. Load them again.");
      const at = this.clock();
      this.db
        .prepare(
          `INSERT INTO development_projects (project, mode, settings, revision, at) VALUES (?, ?, ?, 1, ?)
           ON CONFLICT(project) DO UPDATE SET mode = excluded.mode, settings = excluded.settings, revision = revision + 1, at = excluded.at`,
        )
        .run(project, settings.mode, JSON.stringify(settings), at);
      new AuditLog(this.db).record({ kind: "user" }, "development-settings", project, settings.mode, null, at);
      return this.of(project);
    });
    this.onSave();
    return saved;
  }
}
