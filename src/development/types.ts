// The words development coordination uses, shared by the engine and the page. No code of either is imported here.

/** `observe`: the owner is shown what is found. `coordinate`: agents are told too, and can register and report. */
export const DEVELOPMENT_MODES = ["off", "observe", "coordinate"] as const;
export type DevelopmentMode = (typeof DEVELOPMENT_MODES)[number];

export interface CheckCommand {
  id: string;
  label: string;
  /** Run by the system's shell at the top of an integration's own checkout. Only the owner writes one. */
  command: string;
  minutes: number;
}
export interface DevelopmentSettings {
  mode: DevelopmentMode;
  /** The branch everything is compared with and integrated on. Null: origin/main, main or master, whichever is there first. */
  target: string | null;
  /** Whether a notice may start a turn of the session it is for. Off: it waits to be read. */
  wake: boolean;
  /** Read the project's GitHub Actions through the owner's own `gh`. */
  github: boolean;
  /** How often a failed run may be run again by itself, to tell a flaky one. 0: never. */
  reruns: number;
  /** How many corrections of one failure are waited for before the leader and the owner are asked. */
  corrections: number;
  /** Run once in an integration's checkout before its checks, such as `npm ci`. */
  setup: CheckCommand | null;
  checks: CheckCommand[];
}
export interface SettingsView extends DevelopmentSettings {
  project: string;
  revision: number;
}

/** How a branch's session is known. `several`: more than one works in its checkout, so none is named. */
export const BRANCH_SOURCES = ["registered", "folder", "several", "unknown"] as const;
export type BranchSource = (typeof BRANCH_SOURCES)[number];
/** `complete` was said of one exact commit: a later commit makes it `active` again. */
export const BRANCH_STATES = ["active", "complete", "merged", "gone"] as const;
export type BranchState = (typeof BRANCH_STATES)[number];

export interface BranchView {
  id: string;
  ref: string;
  checkout: string | null;
  session: string | null;
  source: BranchSource;
  task: string | null;
  pull: number | null;
  /** Branches it said it builds on. */
  needs: string[];
  state: BranchState;
  commit: string;
  tree: string;
  base: string | null;
  files: number;
  /** Paths with uncommitted work, and whether that work was compared too. */
  uncommitted: { paths: number; compared: boolean } | null;
  committedAt: number;
  changedAt: number;
  ci: CiSummary | null;
}

/** `overlap`: both touched the same paths and Git merges them. `conflict`: Git's own merge of the two commits fails. */
export type OverlapKind = "overlap" | "conflict";
export interface OverlapView {
  id: string;
  kind: OverlapKind;
  /** Branch ids. `other` null: the target itself. */
  one: string;
  other: string | null;
  /** The exact commits the finding is about. */
  commits: [string, string];
  /** It took uncommitted work into account. */
  uncommitted: boolean;
  paths: Array<{ path: string; kind: string }>;
  /** How many paths there are in all, when `paths` is cut. */
  count: number;
  /** Which of the two is best integrated first, by id (null: the target), and why. */
  first: string | null;
  why: string;
  openedAt: number;
  at: number;
}

export const CI_CLASSES = ["infrastructure", "flaky", "pre-existing", "regression", "unknown"] as const;
export type CiClass = (typeof CI_CLASSES)[number];
export type CiState = "none" | "pending" | "passed" | "failed";
export interface CiSummary {
  state: CiState;
  commit: string;
  /** Checks of that commit: how many passed, failed and still run. */
  passed: number;
  failed: number;
  pending: number;
  url: string | null;
}
export interface FailureView {
  id: string;
  branch: string;
  commit: string;
  check: string;
  step: string | null;
  class: CiClass;
  why: string;
  /** What the failure names, such as failing tests. Text from the run: data. */
  evidence: string[];
  url: string | null;
  attempt: number;
  corrections: number;
  state: "open" | "correcting" | "verified" | "escalated" | "superseded" | "excused";
  at: number;
}

export const INTEGRATION_STATES = ["merging", "conflict", "checking", "passed", "failed", "stale", "interrupted"] as const;
export type IntegrationState = (typeof INTEGRATION_STATES)[number];
export interface IntegrationInput {
  ref: string;
  commit: string;
  /** Its place in the order, and what put it there. */
  why: string;
  outcome: "merged" | "conflict" | "waiting" | "resolved";
  conflicts: Array<{ path: string; kind: string }>;
  /** The branch it conflicts with, or the target. */
  against: string | null;
  /** The approved resolution that stood in for it. */
  resolution: string | null;
}
export interface CheckResult {
  check: string;
  label: string;
  /** The tree it ran on. The same tree and command are not run twice. */
  tree: string;
  /** What that tree is: the combination, the target alone, or one branch or some of them. */
  of: string[];
  passed: boolean | null;
  exit: number | null;
  ms: number;
  tail: string;
}
export interface IntegrationView {
  id: string;
  state: IntegrationState;
  /** Whether it is still about the commits the branches and the target have now, and what changed if not. */
  current: boolean;
  staleBecause: string | null;
  target: { ref: string; commit: string };
  inputs: IntegrationInput[];
  /** The combined commit, in the engine's own store. */
  commit: string | null;
  tree: string | null;
  checkout: string | null;
  results: CheckResult[];
  verdict: string | null;
  at: number;
  endedAt: number | null;
}
export interface ResolutionView {
  id: string;
  integration: string;
  /** The branches it brings together, at the commits it was made for. */
  refs: string[];
  commits: string[];
  commit: string;
  by: string;
  state: "proposed" | "approved" | "declined" | "stale";
  files: string[];
  at: number;
}

export const DEPLOYMENT_OUTCOMES = ["running", "succeeded", "failed", "rolled-back", "interrupted", "observed"] as const;
export type DeploymentOutcome = (typeof DEPLOYMENT_OUTCOMES)[number];
export interface Version {
  commit: string | null;
  tree: string | null;
  schema: number | null;
}
export interface DeploymentView {
  id: string;
  kind: "deployment" | "rollback" | "observed";
  /** Who ran it. Null: not known, and never inferred. */
  by: string | null;
  authorization: string | null;
  from: Version;
  to: Version;
  pulls: number[];
  backup: { id: string; location: string; verified: boolean } | null;
  startedAt: number | null;
  endedAt: number | null;
  /** Null: not known. `atMost`: only the time between the last sign of one version and the first of the next is known. */
  downtime: { ms: number; atMost: boolean } | null;
  checks: Array<{ when: "before" | "after"; name: string; passed: boolean; said: string }>;
  outcome: DeploymentOutcome;
  note: string | null;
  /** The deployment this one undid. */
  undid: string | null;
}

export interface NoticeView {
  id: string;
  kind: "conflict" | "overlap" | "ci-failed" | "ci-escalated" | "ci-verified" | "integration-failed" | "resolution";
  about: string;
  facts: Record<string, unknown>;
  at: number;
}
export interface DevelopmentView {
  settings: SettingsView;
  target: { ref: string; commit: string } | null;
  lookedAt: number | null;
  /** What the last look couldn't do, in words. */
  trouble: string | null;
  /** Branches with work the target doesn't have that were left out, being old and nobody's. */
  leftOut: number;
  branches: BranchView[];
  overlaps: OverlapView[];
  failures: FailureView[];
  integrations: IntegrationView[];
  resolutions: ResolutionView[];
}
