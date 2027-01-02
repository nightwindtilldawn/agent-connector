// Development coordination, put together (ADR 0010): the branches and where they meet, integrations, CI, and what is told
// of them. The engine makes one of these and calls `pass` on a timer. Nothing here decides who may work on what: tasks,
// claims and roles are asked, never written.
import { join } from "node:path";
import type { Db } from "../db.ts";
import type { AgentAccess } from "../messaging/access.ts";
import type { EngineSender } from "../messaging/messenger.ts";
import { Branches } from "./branches.ts";
import { CiMonitor, type CiSource } from "./ci.ts";
import { GithubActions } from "./ci-github.ts";
import { type Runner, runCommand } from "./command.ts";
import { GitRepository, type SourceControl } from "./git.ts";
import { ENGINE_ENDS, IntegrationManager } from "./integration.ts";
import { Notices, type NoticesDeps } from "./notices.ts";
import type { AgentCaller } from "../working-claims.ts";
import { DevelopmentError, DevelopmentProjects } from "./settings.ts";
import type { DevelopmentSummary, DevelopmentView } from "./types.ts";

/** How often the engine makes a pass, */
export const PASS_MS = 20_000;
/** and how often one reads the checks: a commit's take minutes, and each reading is a request. */
const CI_EVERY_MS = 60_000;

/** Said in list_tasks, which agents read already: the instructions at a session's start have no room for it. */
const ASKS =
  "This project coordinates its branches. Register the branch you work on with the development tool, read its status when news isn't 0, and report the branch complete there at its last commit.";
/** Said only to a session that holds a task whose branch another one registered. */
export const TAKE_OVER = "You hold the task of each branch in toTakeOver now. Register that branch with its task to go on with it.";

export interface DevelopmentDeps {
  dataDir: string;
  access: Pick<AgentAccess, "check">;
  /** The project a session's folder is in, as the claims place it. */
  projectOf(workspace: string | null): string | null;
  /** The tasks a task waits for. */
  taskNeeds(task: string): readonly string[];
  /** Whether a designation reaches a task (WorkClaims.reaches). None: one for a part of the project leads nothing here. */
  reaches?(designation: string, task: string): boolean;
  /** The messenger's sender for this module. None: nobody is woken, and what is found waits to be read. */
  send?: EngineSender;
  /** Where checks are read from beside this computer. Default: GitHub Actions, through the owner's own `gh`. */
  sources?: readonly CiSource[];
  run?: Runner;
  /** This run of the engine. */
  engine: string;
  clock?: () => number;
  onChange?: () => void;
}

export class Development {
  readonly projects: DevelopmentProjects;
  readonly notices: Notices;
  readonly branches: Branches;
  readonly integrations: IntegrationManager;
  readonly ci: CiMonitor;
  /** The folder integrations are checked in. */
  readonly folder: string;
  private readonly deps: DevelopmentDeps;
  private readonly repositories = new Map<string, GitRepository>();
  private readonly troubles = new Map<string, string>();
  private readonly checkedAt = new Map<string, number>();
  private readonly clock: () => number;
  private passing: Promise<void> | null = null;

  constructor(db: Db, deps: DevelopmentDeps) {
    this.deps = deps;
    const { clock = Date.now } = deps;
    this.clock = clock;
    const { access, onChange, engine, taskNeeds, run = runCommand } = deps;
    this.folder = join(deps.dataDir, "development", "integrations");
    this.projects = new DevelopmentProjects(db, clock, () => this.integrations.halt());
    const projectOf = (workspace: string | null) => deps.projectOf(workspace);
    this.notices = new Notices(db, {
      ...{ projectOf, clock },
      concerns: (project, session) => {
        const [audience, its] = [this.branches.audience(project), this.branches.concerns(project, session)];
        return (refs, kind) => audience(kind, refs)?.includes(session) ?? its(refs);
      },
      // Whether anybody has the task is said as it is when a failure is read, and isn't written down with it.
      facts: (project, kind, facts) => {
        const row = kind === "ci-failed" ? this.branches.row(project, String(facts.branch)) : undefined;
        return row && this.branches.worker(project, row, []).heldBy === null ? { ...facts, task: row.task, heldBy: null } : facts;
      },
      leaders: (project, refs) => {
        const tasks = new Map(this.branches.rows(project).map((r) => [r.ref, r.task]));
        return this.branches.leaders(
          project,
          refs.map((ref) => tasks.get(ref) ?? null),
        );
      },
      current: (project, notice) => this.current(project, notice),
    });
    const { projects, notices, folder } = this;
    const source = (project: string): SourceControl => this.repository(project);
    const branches: Branches = new Branches(db, {
      ...{ projects, notices, clock, access, onChange, source, projectOf },
      reaches: (designation, task) => deps.reaches?.(designation, task) ?? false,
      ci: (project, commit) => this.ci.summary(project, commit),
    });
    this.branches = branches;
    const sources = deps.sources ?? [new GithubActions((project) => this.repository(project).remote(), undefined, clock)];
    this.ci = new CiMonitor(db, { projects, branches, notices, sources, clock, onChange });
    this.integrations = new IntegrationManager(db, {
      ...{ projects, branches, notices, clock, folder, run, taskNeeds, source, engine, onChange },
      checked: (project, id, results) => this.ci.local(project, id, results),
    });
  }

  repository(project: string): GitRepository {
    const known = this.repositories.get(project);
    if (known) return known;
    const made = new GitRepository(project, this.deps.dataDir);
    this.repositories.set(project, made);
    return made;
  }

  /** At the engine's start: what an earlier run left unfinished is settled. */
  recover(): Promise<void> {
    return this.integrations.recover();
  }

  /**
   * One pass over every project this is on for: a look, then what follows from it. With none it is one read. A call while
   * one is running gets that one, so a slow pass is never doubled. A project that can't be looked at doesn't hold the others.
   * Only what may not go on ends at each call, also while a pass is waiting for Git or for GitHub.
   */
  pass(): Promise<void> {
    this.integrations.halt();
    this.passing ??= this.all().finally(() => {
      this.passing = null;
    });
    return this.passing;
  }

  private async all(): Promise<void> {
    const on = this.projects.on();
    for (const project of on) {
      if (this.projects.of(project).mode === "off") continue; // turned off since this pass began
      try {
        await this.branches.observe(project);
        this.integrations.refresh(project);
        const now = this.clock();
        if (now - (this.checkedAt.get(project) ?? Number.NEGATIVE_INFINITY) >= CI_EVERY_MS) {
          await this.ci.pass(project);
          this.checkedAt.set(project, now);
        }
        this.troubles.delete(project);
      } catch (error) {
        // Shown on the page. In the log once, and again only when it says something else.
        const said = (error as Error).message;
        if (this.troubles.get(project) !== said) console.error(`[development] couldn't look at ${project}: ${said}`);
        this.troubles.set(project, said);
      }
    }
    for (const project of on) if (this.projects.of(project).mode === "coordinate") this.notices.passOn(project);
    const may = (project: string) => this.projects.wakes(project);
    const waking = on.filter(may);
    if (this.deps.send && waking.length) await this.notices.wake(waking, this.deps.send, may);
  }

  /**
   * Whether a finding is about how things are, by the last look and the owner's choice. While that names a target nobody
   * has looked for yet, nobody can say of any. What a look records itself, it also takes back itself.
   */
  private current(project: string, { kind, about, facts }: Parameters<NoticesDeps["current"]>[1]): boolean {
    if (this.branches.retargeted(project)) return false;
    if (kind === "integration-failed") return this.integrations.view(about)?.stale === null;
    if (kind === "integration-interrupted") return this.integrations.unanswered(about);
    if (kind === "ci-silent" && !this.projects.asksGithub(project)) return false;
    if (kind === "ci-failed" || (kind === "ci-silent" && facts.commit))
      return this.branches.rows(project).some((r) => r.ref === facts.branch && r.commit_id === facts.commit);
    return true;
  }

  /** What list_tasks says to a session in a project that coordinates its branches. Null: this one takes no part. */
  asks(caller: AgentCaller): { note: string; yourBranches: string[]; toTakeOver?: Array<{ branch: string; task: string }>; news: number } | null {
    if (!this.projects.agentsAnywhere()) return null;
    try {
      const { project, session } = this.branches.admitted(caller);
      const passed = this.branches.passed(project);
      const its = this.branches.rows(project).filter((r) => r.session === session && r.source === "registered" && !passed(r));
      const toTakeOver = this.branches.toTakeOver(project, session);
      return {
        note: toTakeOver.length ? `${ASKS} ${TAKE_OVER}` : ASKS,
        yourBranches: its.map((r) => r.ref),
        ...(toTakeOver.length && { toTakeOver }),
        news: this.notices.waiting(project, session),
      };
    } catch (error) {
      if (error instanceof DevelopmentError) return null;
      throw error;
    }
  }

  /** Each project this is on for, in a few numbers: what the Workbench marks. */
  summaries(): DevelopmentSummary[] {
    return this.projects.on().map((project) => {
      const { branches, overlaps } = this.branches.view(project);
      const [latest] = this.integrations.list(project);
      return {
        project,
        branches: branches.length,
        conflicts: overlaps.filter((o) => o.kind === "conflict").length,
        failures: this.ci.view(project).filter((f) => f.state === "open" || f.state === "correcting" || f.state === "escalated").length,
        integration: latest && !latest.stale ? latest.state : null,
        waiting: this.integrations.resolutions(project).filter((r) => r.state === "proposed").length,
      };
    });
  }

  /** What the page and the tool show of a project. */
  view(project: string): DevelopmentView {
    const branches = this.branches.view(project);
    return {
      settings: this.projects.of(project),
      ...branches,
      trouble: branches.trouble ?? this.troubles.get(project) ?? this.ci.trouble(project),
      failures: this.ci.view(project),
      silent: this.ci.silent(project),
      integrations: this.integrations.list(project),
      resolutions: this.integrations.resolutions(project),
      unheard: this.projects.of(project).mode === "coordinate" ? this.notices.unheard(project) : [],
    };
  }

  /** Ends what runs, before the engine does. What was running is recorded as interrupted, and told to the session that asked for it. */
  async close(): Promise<void> {
    for (const project of this.integrations.busy()) {
      this.integrations.stop(project, ENGINE_ENDS);
      await this.integrations.settled(project);
    }
  }
}
