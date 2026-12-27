// What the page gets of deployments (ADR 0010, decisions 8 to 11). It reads the history, and it can have a plan worked
// out, which changes nothing. It never carries one out: that is a command the owner starts outside the engine it stops,
// and the approval it then asks for is given in the desktop app, for one plan the engine finds in the history itself.
import { execFile } from "node:child_process";
import { join } from "node:path";
import type { OperationScope } from "../operation-registry.ts";
import type { RecordedRun } from "./engine.ts";
import type { By, Checkpoint, Deployment, Plan, Version } from "./history.ts";
import { scopeOf } from "./host.ts";
import type { PlanBody } from "./plan.ts";

export interface DeploymentsView {
  /** What runs now. Null: it isn't on record, for the reason in `trouble`. */
  now: { version: Version; folder: string; changed: boolean; since: number } | null;
  deployments: Deployment[];
  checkpoints: Checkpoint[];
  trouble: string | null;
}
export interface PlanView {
  id: string;
  digest: string;
  kind: Plan["kind"];
  at: number;
  body: PlanBody;
  /** The command that carries it out. */
  command: string;
}

const PLAN_MS = 10 * 60_000;

export class DeploymentsPage {
  private readonly run: () => RecordedRun | undefined;
  private readonly dataDir: string;
  private readonly folder: string;
  private planning = false;

  constructor(run: () => RecordedRun | undefined, dataDir: string, folder: string) {
    this.run = run;
    this.dataDir = dataDir;
    this.folder = folder;
  }

  private get history() {
    return this.run()?.history ?? null;
  }

  view(): DeploymentsView {
    const trouble = this.run() ? this.run()!.trouble : "This start isn't recorded yet.";
    const none: DeploymentsView = { now: null, deployments: [], checkpoints: [], trouble };
    if (!this.history) return none;
    try {
      const last = this.history.lastRun();
      const now = last && last.pid === process.pid ? { version: last.version, folder: last.folder, changed: last.changed, since: last.startedAt } : null;
      return { now, deployments: this.history.list(30), checkpoints: this.history.checkpoints().slice(0, 30), trouble };
    } catch (error) {
      return { ...none, trouble: (error as Error).message };
    }
  }

  plan(idOrDigest: string): PlanView | null {
    const plan = this.history?.planned(idOrDigest) ?? null;
    if (!plan) return null;
    const command = `node "${join(this.folder, "src", "deployment", "run.ts")}" carry ${plan.id}`;
    return { id: plan.id, digest: plan.digest, kind: plan.kind, at: plan.at, body: plan.body as PlanBody, command };
  }

  /** Works a plan out, in a program of its own: it copies and opens the ledger several times over. */
  async prepare(ask: { to: string } | { back: string; data: boolean }, by: By): Promise<PlanView> {
    if (this.planning) throw new Error("A plan is being worked out already.");
    const what = "to" in ask ? ["--to", ask.to] : ["--back", ask.back, ...(ask.data ? ["--data"] : [])];
    if (what.some((w, i) => i === 1 && !/^[\w./-]{1,200}$/.test(w))) throw new Error("Name a commit, a branch or a deployment.");
    this.planning = true;
    try {
      const said = await new Promise<string>((done, fail) =>
        execFile(
          process.execPath,
          ["--no-warnings", join(import.meta.dirname, "run.ts"), "plan", ...what, "--by", JSON.stringify(by), "--folder", this.folder, "--json"],
          {
            env: { ...process.env, AGENT_CONNECTOR_DATA: this.dataDir },
            cwd: this.folder,
            timeout: PLAN_MS,
            windowsHide: true,
            maxBuffer: 1 << 26,
          },
          (error, out, said) => (error ? fail(new Error(why(said) || "The plan couldn't be worked out.")) : done(out)),
        ),
      );
      const { id } = JSON.parse(said) as Plan;
      const plan = this.plan(id);
      if (!plan) throw new Error("The plan isn't on record.");
      return plan;
    } finally {
      this.planning = false;
    }
  }

  /** What the owner says afterwards of a version nobody recorded as deployed. */
  state(deployment: unknown, by: unknown, words: unknown): void {
    if (!this.history) throw new Error("The deployment history can't be written now.");
    if (typeof words !== "string" || !words.trim() || words.length > 500) throw new Error("Say it in up to 500 characters.");
    const whose: By | null =
      by === "owner" ? { kind: "owner" } : typeof by === "string" && /^[a-z0-9-]{1,40}:[\w-]{1,120}$/.test(by) ? { kind: "session", session: by } : null;
    if (!whose) throw new Error("Name the session, or say that it was you.");
    this.history.state(String(deployment), whose, words.trim());
  }

  /**
   * Why an approval for this scope can't be asked for or given, or null. A request comes from a program that only holds
   * the hook key: so its plan has to be one the engine finds itself, word for word, with nothing in its way.
   */
  vouch = (operation: string, scope: OperationScope): string | null => {
    if (operation !== "deployment" && operation !== "restoration") return null;
    const plan = this.history?.planned(scope.binds.plan ?? "") ?? null;
    if (!plan || plan.kind !== operation) return "unknown-plan";
    if (JSON.stringify(scopeOf(plan)) !== JSON.stringify(scope)) return "another-plan";
    return (plan.body as PlanBody).blockers.length ? "plan-is-blocked" : null;
  };
}

/** The last line of what a program said when it failed, without its trace. */
const why = (said: string) =>
  said
    .split(/\r?\n/)
    .filter((l) => l.trim() && !/^\s+at |^Node\.js v|^\s*\^/.test(l))
    .map((l) => /^\w*Error: (.+)/.exec(l)?.[1] ?? l)
    .at(-1)
    ?.slice(0, 500);
