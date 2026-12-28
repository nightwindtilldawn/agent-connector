// What deployments are written down as, shared by the command, the engine and the page. Nothing is imported here.

/** A version of the application: a commit, and the ledger schema its code writes. Null: not known. */
export interface Version {
  commit: string | null;
  tree: string | null;
  branch: string | null;
  schema: number | null;
}
/** Who had it done. `unknown` is an answer: nobody recorded it, and it is never worked out from other signs. */
export type By = { kind: "session"; session: string } | { kind: "owner" } | { kind: "unknown" };
/** On whose word. */
export type Authorization =
  | { kind: "approved"; request: string; digest: string; at: number }
  /** What the owner said of it afterwards, as their statement. */
  | { kind: "stated"; words: string; at: number }
  | { kind: "none" }
  | { kind: "unknown" };
export interface Check {
  name: string;
  ok: boolean;
  detail: string;
}
export type DeploymentKind = "first" | "deployment" | "restoration" | "outside";
/**
 * `running`: a command is carrying it out, or was stopped while it did. `done`: the version runs and its checks passed.
 * `failed`: it runs, or should, and a check failed. `undone`: taken back before it had any effect. Its checks afterwards are
 * of the version from before: `backWrong` where one of them failed.
 */
export type DeploymentState = "running" | "done" | "failed" | "undone" | "seen";
export interface Deployment {
  id: string;
  kind: DeploymentKind;
  state: DeploymentState;
  /** The installation's folder. */
  folder: string;
  from: Version;
  to: Version;
  by: By;
  authorization: Authorization;
  pulls: Array<{ number: number | null; title: string; commit: string }>;
  checkpoint: string | null;
  /** The deployment a restoration takes back. */
  restores: string | null;
  plan: string | null;
  checksBefore: Check[];
  checksAfter: Check[];
  startedAt: number;
  /** When the engine was stopped and when it answered again. For one seen from outside: last seen, and seen again. */
  downFrom: number | null;
  downTo: number | null;
  endedAt: number | null;
  detail: string | null;
  steps: Array<{ step: string; state: "begun" | "done" | "failed"; at: number; detail: string | null }>;
}
/** Whether what was there before was put back, and doesn't run as it did. */
export const backWrong = (d: Pick<Deployment, "state" | "checksAfter">): boolean => d.state === "undone" && d.checksAfter.some((c) => !c.ok);
export interface Plan {
  id: string;
  digest: string;
  kind: "deployment" | "restoration";
  by: By;
  body: Record<string, unknown>;
  at: number;
}
export interface Checkpoint {
  id: string;
  folder: string;
  version: Version;
  /** Of its manifest, which names the digest of every file in it. */
  digest: string;
  bytes: number;
  files: number;
  at: number;
  verifiedAt: number | null;
  /** Why it can't be used, as the last verification found, or null. */
  problem: string | null;
}

export interface PlanBody extends Record<string, unknown> {
  folder: string;
  from: Version;
  to: Version;
  /** `code`: only the version changes. `code-and-data`: the ledger and the settings go back to the checkpoint too. */
  mode: "code" | "code-and-data";
  checkpoint: { id: string; digest: string; at: number } | null;
  restores: string | null;
  /** Pull requests that come in, and those that are only in the version that is left. */
  pulls: Deployment["pulls"];
  without: Deployment["pulls"];
  /** The ledger's schema now, and after it. */
  schema: { now: number | null; after: number | null };
  packages: boolean;
  lost: Lost[];
  /** Records that don't go back, by kind, and how many of the checkpoint's are made what they are now. */
  stays: Record<string, number>;
  /** Records that stay, and the earlier version has no place for, by kind: kept beside the ledger for one that has. */
  aside: Record<string, number>;
  /** What the version's own upgrade takes out of the ledger or rewrites in it. */
  upgrade: Upgraded[];
  /** By kind, a digest of everything that could be lost and of what the upgrade is done to. What is approved is exactly this. */
  scope: Record<string, string>;
  /** Settings files that go back too, because that was asked for. The others stay as they are. */
  settings: string[];
  /** What each of those is now, by its digest. Null: it isn't there. What is approved is replacing exactly this. */
  replaces: Record<string, string | null>;
  checks: Check[];
  blockers: string[];
  warnings: string[];
  start: "app" | "engine";
}

/** What the ledger has now that the restored one won't, for one kind of record. */
export interface Lost {
  what: string;
  /** Rows made since, rows changed since (which would be as they were), and rows deleted since (which would be back). */
  added: number;
  changed: number;
  removed: number;
  /** Whether the engine reads all of it again by itself, from the agents' own files or from Git. */
  again: boolean;
  /** Whether agents at work add to it all the time: what comes until the stop goes too, also where nothing has come yet. */
  ongoing: boolean;
}
/** What an upgrade does to one kind of record. */
export interface Upgraded {
  what: string;
  /** Rows that aren't there any more under their own key, and rows that say something else. */
  gone: number;
  changed: number;
  /** A digest of those rows as they are before it. What is approved is this for exactly them. */
  rows: string;
  /** Whether agents at work add to it all the time: it is done to what comes until the stop too, and not asked again. */
  ongoing: boolean;
}

export interface DeploymentsView {
  /** The installation this engine runs from. */
  folder: string;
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
