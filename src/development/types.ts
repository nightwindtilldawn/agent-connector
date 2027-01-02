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
  /** The session that had its task last and may hold it still, where that is another one than `session`, which registered it. */
  passedTo: string | null;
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
  /** The checks of its own commit. Null: none yet, or it has no commit of its own. */
  ci: CiSummary | null;
  /** Where it has no commit of its own: the checks of the target's commit it is at. They say nothing of its work. */
  startsFrom: CiSummary | null;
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
  /** How many of the failed ones were found not to be due to the branch. They failed all the same. */
  excused: number;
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

/**
 * `conflict`: some of it couldn't be merged. The rest was, and its checks ran. `interrupted`: the engine stopped, or the
 * owner did. Whether a result still counts is `stale`'s to say.
 */
export const INTEGRATION_STATES = ["merging", "checking", "passed", "failed", "conflict", "interrupted"] as const;
export type IntegrationState = (typeof INTEGRATION_STATES)[number];
export interface IntegrationInput {
  ref: string;
  commit: string;
  /** Whether it was reported complete. One that is opened again since makes the result out of date. */
  complete: boolean;
  /** What put it at its place in the order. */
  why: string;
  /** `waiting`: what it needs isn't in. `resolved`: an approved resolution stood in for it. */
  outcome: "pending" | "merged" | "resolved" | "conflict" | "waiting";
  conflicts: Array<{ path: string; kind: string }>;
  /** The branch it conflicts with, or the target. Null: only with several of them together, or it doesn't. */
  against: string | null;
  resolution: string | null;
}
/**
 * Why a check of the combination fails. `target`: it fails there without any of them, and they add nothing to that.
 * `branch`: one of them fails by itself. `together`: these pass by themselves and fail as one. `flaky`: the same tree
 * also passed. `unknown`: not found out within the runs allowed. Whose it is says nothing of whether the check passed: only
 * a flaky one did.
 */
export const CAUSES = ["target", "branch", "together", "flaky", "unknown"] as const;
export type Cause = (typeof CAUSES)[number];
export interface CheckFailure {
  check: string;
  cause: Cause;
  refs: string[];
}
export interface CheckResult {
  check: string;
  label: string;
  /** The tree it ran on. */
  tree: string;
  /** The branches in that tree, on the target. None: the target alone. */
  of: string[];
  passed: boolean | null;
  exit: number | null;
  ms: number | null;
  /** The end of its output. Text from the run: data. */
  tail: string;
  /** It ran on this tree before, and passed. */
  reused: boolean;
}
export interface IntegrationView {
  id: string;
  state: IntegrationState;
  /** Why it is no longer about what the branches and the target are now. Null: it still is. */
  stale: string | null;
  target: { ref: string; commit: string };
  inputs: IntegrationInput[];
  /** The combined commit and its tree, in the engine's own store. */
  commit: string | null;
  tree: string | null;
  results: CheckResult[];
  failures: CheckFailure[];
  by: string | null;
  at: number;
  endedAt: number | null;
}
export interface ResolutionView {
  id: string;
  integration: string;
  /** The branches it brings together, each at the commit it was made for. */
  parts: Array<{ ref: string; commit: string }>;
  commit: string;
  tree: string;
  by: string;
  state: "proposed" | "approved" | "declined" | "stale";
  /** What it changes beside Git's own merge of the two. `asked`: Git left that path in conflict. */
  files: Array<{ path: string; asked: boolean }>;
  at: number;
}

export interface NoticeView {
  id: string;
  kind: "conflict" | "overlap" | "ci-failed" | "ci-escalated" | "ci-verified" | "ci-silent" | "integration-failed" | "integration-interrupted" | "resolution";
  about: string;
  /** It was for this session, and nobody can say whether its message arrived there. Told in its place to those who lead. */
  notHeardBy?: string;
  facts: Record<string, unknown>;
  at: number;
}
/** Finished work whose checks have said nothing for too long. */
export interface SilentView {
  /** The branch's id, its name and the commit nothing is known of. */
  branch: string;
  ref: string;
  commit: string;
  task: string | null;
  since: number;
  /** Checks of it that began and haven't ended. */
  running: number;
  /** Why the service that runs them can't be read, in its own words. Null: it can be. */
  why: string | null;
}
/** News that may not have reached its session, with nobody who leads there told of it in its place for certain. */
export interface UnheardView {
  id: string;
  kind: NoticeView["kind"];
  session: string;
  /** The names of the branches it is about. */
  branches: string[];
  /** When its message left. */
  at: number;
}
/** A project in a few numbers. */
export interface DevelopmentSummary {
  project: string;
  branches: number;
  conflicts: number;
  /** Failed checks that are still open. */
  failures: number;
  /** The latest integration, while it still is about what the branches are now. */
  integration: IntegrationState | null;
  /** Resolutions that wait for the owner. */
  waiting: number;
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
  silent: SilentView[];
  integrations: IntegrationView[];
  resolutions: ResolutionView[];
  unheard: UnheardView[];
}
