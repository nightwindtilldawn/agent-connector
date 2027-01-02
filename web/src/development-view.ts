// What the page says about branches, checks, integrations and deployments (web/src/Development.tsx, Deployments.tsx).
// Pure functions, tested without a window (test/development-view.test.ts). Text from a run or a branch is shown as it
// is, and nothing is decided from it.
import { backWrong, type By, type Deployment, type Lost, type PlanBody, type Upgraded } from "../../src/deployment/types.ts";
import type {
  BranchView,
  CheckFailure,
  CiClass,
  CiSummary,
  DevelopmentMode,
  DevelopmentSettings,
  DevelopmentView,
  FailureView,
  IntegrationInput,
  IntegrationView,
  OverlapView,
  SilentView,
  UnheardView,
} from "../../src/development/types.ts";
import type { Tone } from "./team-view.ts";
import { counted } from "./words.ts";

export type NameOf = (session: string) => string;
export const short = (commit: string | null | undefined) => commit?.slice(0, 8) ?? "unknown";
const listed = (names: readonly string[]) => (names.length < 2 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);

export const DEVELOPMENT_SETTING: Record<DevelopmentMode, { label: string; says: string }> = {
  off: { label: "Off", says: "Branches aren't looked at." },
  observe: { label: "Watch", says: "You see where branches conflict and which checks fail. No agent is told." },
  coordinate: {
    label: "Coordinate",
    says: "Agents are told of conflicts and failed checks of their own branches. They can register branches and start integrations.",
  },
};

/** A state in a few words with its tone, for a line of the overview. */
export interface Line {
  id: "conflicts" | "checks" | "integration";
  label: string;
  value: string;
  tone: Tone | "off";
  note?: string;
}

const open = (f: FailureView) => f.state === "open" || f.state === "correcting" || f.state === "escalated";
export const openFailures = (v: Pick<DevelopmentView, "failures">) => v.failures.filter(open);
export const conflicts = (v: Pick<DevelopmentView, "overlaps">) => v.overlaps.filter((o) => o.kind === "conflict");
/** Branches that are being worked on, or wait to be integrated. */
export const live = (v: Pick<DevelopmentView, "branches">) => v.branches.filter((b) => b.state === "active" || b.state === "complete");
/** Checks that failed on what a branch is at now, for a reason that isn't the branch's. */
export const excusedFailures = (v: Pick<DevelopmentView, "failures" | "branches">) =>
  v.failures.filter((f) => f.state === "excused" && live(v).some((b) => b.id === f.branch && b.ci?.commit === f.commit && b.ci.failed > 0));
/** Decisions that wait for the owner. */
export const proposed = (v: Pick<DevelopmentView, "resolutions">) => v.resolutions.filter((r) => r.state === "proposed");

/**
 * What the checks of the branches' own commits came to. A check that failed is said to have failed, also where no branch
 * is the cause: who has to act is told apart from it.
 */
export function checksSay(v: DevelopmentView): Pick<Line, "value" | "tone"> {
  const seen = live(v).flatMap((b) => (b.ci && b.ci.state !== "none" ? [b.ci] : []));
  const sum = (of: "failed" | "excused" | "pending") => seen.reduce((n, ci) => n + ci[of], 0);
  const excused = sum("excused");
  const caused = openFailures(v).length || sum("failed") - excused;
  if (caused) return { value: `${caused} failed${excused ? `, and ${excused} not because of a branch` : ""}`, tone: "danger" };
  if (excused) return { value: `${excused} failed, not because of a branch`, tone: "warning" };
  if (sum("pending")) return { value: "Running", tone: "info" };
  return seen.length ? { value: "Passed", tone: "success" } : { value: v.settings.github ? "None yet" : "Not followed", tone: "off" };
}
/** The line over the branches where none of them needs anything, or null. */
export function quietSays(v: DevelopmentView): Pick<Line, "value" | "tone"> | null {
  if (v.lookedAt === null || conflicts(v).length || openFailures(v).length) return null;
  const { value, tone } = checksSay(v);
  if (tone === "success") return { value: "No conflicts, and no check failed.", tone };
  if (tone === "warning") return { value: `No conflicts. Checks: ${value}.`, tone: "neutral" };
  return tone === "danger"
    ? { value: `No conflicts. Checks: ${value}. What they mean is being worked out.`, tone: "neutral" }
    : { value: "No conflicts.", tone: "success" };
}

export function overviewLines(v: DevelopmentView): Line[] {
  const meets = conflicts(v).length;
  const last = v.integrations[0];
  return [
    {
      id: "conflicts",
      label: "Conflicts",
      value: meets ? counted(meets, "conflict") : v.lookedAt === null ? "Not looked at yet" : "None",
      tone: meets ? "warning" : v.lookedAt === null ? "off" : "success",
      note: `${counted(live(v).length, "branch").replace("branchs", "branches")} compared${v.target ? ` on ${v.target.ref}` : ""}`,
    },
    { id: "checks", label: "Checks", ...checksSay(v) },
    {
      id: "integration",
      label: "Integration",
      value: last ? integrationState(last).label : "None yet",
      tone: last ? integrationState(last).tone : "off",
    },
  ];
}

export const refOf = (v: Pick<DevelopmentView, "branches" | "target">, id: string | null) =>
  id === null ? (v.target?.ref ?? "the target") : (v.branches.find((b) => b.id === id)?.ref ?? "a branch that is gone");

/** The session to ask about a branch: the one it passed to with its task, or else the one it is attributed to. */
export const worksOn = (b: BranchView | undefined): string | null => b?.passedTo ?? b?.session ?? null;
/** Whose a branch is, or why nobody is named. */
export function whose(b: BranchView, nameOf: NameOf): string {
  if (b.passedTo && b.session) return `${nameOf(b.passedTo)} got it with its task, ${nameOf(b.session)} registered it`;
  if (b.session) return b.source === "registered" ? nameOf(b.session) : `${nameOf(b.session)}, by its folder`;
  return b.source === "several" ? "Several sessions work in its folder" : "No session known";
}

const NEWS: Record<UnheardView["kind"], string> = {
  conflict: "Conflict",
  overlap: "Same files",
  "ci-failed": "Failed check",
  "ci-escalated": "Check that needs a decision",
  "ci-verified": "Check that passes again",
  "ci-silent": "Checks that say nothing",
  "integration-failed": "Integration that failed",
  "integration-interrupted": "Integration that was cut short",
  resolution: "Resolution",
};
/** News that may not have arrived: what it is, and of which branches. */
export const unheardSays = (u: Pick<UnheardView, "kind" | "branches">) => `${NEWS[u.kind]}: ${listed(u.branches)}`;

/** Finished work whose checks say nothing: of which branch, and whether there is no result or nobody can read it. `ago`: since when. */
export function silentSays(s: Pick<SilentView, "ref" | "running" | "why">, ago: string): string {
  if (s.why !== null) return `${s.ref}: nobody could read its checks. That began ${ago}.`;
  return `${s.ref}: finished ${ago}, and ${s.running ? `${counted(s.running, "check")} still running` : "no check has run"}.`;
}

/** Git's own word for each kind of conflict, in plainer ones. One that isn't here is shown as Git says it. */
const REASONS: Record<string, string> = {
  contents: "both changed the same lines",
  "modify/delete": "one changed it, the other deleted it",
  "rename/delete": "one renamed it, the other deleted it",
  "rename/rename": "renamed differently",
  "rename involved in collision": "two files got the same name",
  "file/directory": "a file in one, a folder in the other",
  "distinct modes": "a different kind of file in each",
  binary: "both changed it, and it isn't text",
  unmerged: "not merged",
};
export const pathReason = (kind: string) => REASONS[kind] ?? kind;

/** One finding in a sentence. */
export function meeting(v: DevelopmentView, o: OverlapView): { title: string; says: string; advice: string } {
  const [one, other] = [refOf(v, o.one), refOf(v, o.other)];
  const files = counted(o.count, "file");
  return {
    title: `${one} and ${other}`,
    says:
      o.kind === "conflict"
        ? `Git can't merge ${files}${o.uncommitted ? ", counting work that isn't committed yet" : ""}.`
        : `Both changed ${files}, and Git merges that by itself${o.uncommitted ? ", also with work that isn't committed yet" : ""}.`,
    advice: o.other === null ? `Merge ${other} into ${one}, and settle it there.` : `Integrate ${refOf(v, o.first)} first: ${o.why}.`,
  };
}

export const CLASS: Record<CiClass, { label: string; tone: Tone }> = {
  regression: { label: "New with this branch", tone: "danger" },
  "pre-existing": { label: "Also fails on the target", tone: "neutral" },
  flaky: { label: "Flaky", tone: "neutral" },
  infrastructure: { label: "Infrastructure", tone: "warning" },
  unknown: { label: "Cause unknown", tone: "warning" },
};
export function correction(f: FailureView, allowed: number): string {
  if (f.state === "escalated" && f.class === "infrastructure") return "No change of the branch corrects this. It waits for you or the leader.";
  if (f.state === "escalated") return `Its worker was told ${counted(f.corrections, "time")}, and it still fails. It waits for you or the leader.`;
  if (f.state === "correcting") return `Its worker was told. Correction ${f.corrections + 1} of ${allowed}.`;
  if (f.state === "verified") return "A later run of a new commit passed.";
  if (f.state === "excused") return "It isn't this branch's.";
  if (f.state === "superseded") return "The branch moved on.";
  return "";
}
export function ciState(ci: CiSummary | null): { label: string; tone: Tone | "off" } {
  if (!ci || ci.state === "none") return { label: "No checks", tone: "off" };
  if (ci.state === "failed") {
    const label = `${ci.failed} of ${counted(ci.passed + ci.failed + ci.pending, "check")} failed`;
    return ci.excused < ci.failed ? { label, tone: "danger" } : { label: `${label}, not because of it`, tone: "warning" };
  }
  if (ci.state === "pending") return { label: `${counted(ci.pending, "check")} running`, tone: "info" };
  return { label: `${counted(ci.passed, "check")} passed`, tone: "success" };
}
/** A branch's state and what its own checks say. Those of the commit it only starts from are the target's, and are said to be. */
export function branchSays(b: BranchView): { value: string; tone: Tone | "off"; from: string | null } {
  const [ci, from] = [ciState(b.ci), ciState(b.startsFrom)];
  const parts = [BRANCH_STATE[b.state], b.base === b.commit ? "nothing committed yet" : ci.tone !== "off" && ci.label];
  return {
    ...{ value: parts.filter(Boolean).join(" · "), tone: ci.tone },
    from: from.tone === "off" ? null : `starts from ${short(b.commit)}, where ${from.label.replace(", not because of it", "")}`,
  };
}
export const BRANCH_STATE: Record<BranchView["state"], string> = { active: "In progress", complete: "Complete", merged: "In the target", gone: "Gone" };

export function integrationState(i: Pick<IntegrationView, "state" | "stale">): { label: string; tone: Tone } {
  if (i.state === "merging") return { label: "Merging", tone: "info" };
  if (i.state === "checking") return { label: "Running checks", tone: "info" };
  // What it found was so. It says nothing of the branches as they are now.
  if (i.stale) return { label: "Outdated", tone: "neutral" };
  if (i.state === "passed") return { label: "Passed", tone: "success" };
  if (i.state === "failed") return { label: "Checks failed", tone: "danger" };
  return i.state === "conflict" ? { label: "Conflict", tone: "warning" } : { label: "Interrupted", tone: "neutral" };
}
export const running = (i: Pick<IntegrationView, "state"> | undefined) => i?.state === "merging" || i?.state === "checking";
/** `going`: whether the integration it is a part of still runs. One that was cut short comes to no branch after that. */
export function inputSays(i: IntegrationInput, going: boolean): { label: string; tone: Tone | "off" } {
  if (i.outcome === "merged") return { label: "Merged", tone: "success" };
  if (i.outcome === "resolved") return { label: "Merged with an approved resolution", tone: "success" };
  if (i.outcome === "conflict") return { label: `Left out: conflicts with ${i.against ?? "several of them together"}`, tone: "warning" };
  if (i.outcome === "waiting") return { label: "Left out: it needs a branch that isn't in", tone: "off" };
  return going ? { label: "Next", tone: "info" } : { label: "Not reached", tone: "off" };
}
/** Whose a failure of the combination is. */
export function causeSays({ cause, refs }: CheckFailure, target: string): string {
  if (cause === "target") return `It fails on ${target} without any of these branches.`;
  if (cause === "branch") return `${listed(refs)} fails by itself.`;
  if (cause === "together") return `${listed(refs)} pass alone and fail together.`;
  return cause === "flaky" ? "The same tree also passed." : "Which branch it is wasn't found within the runs allowed.";
}

/** What each check came to on the whole combination, once. One that fails there runs a second time. */
export function wholeChecks(
  i: Pick<IntegrationView, "results" | "tree">,
): Array<{ check: string; label: string; tone: Tone; says: string; tail: string | null }> {
  const runs = new Map<string, IntegrationView["results"]>();
  if (i.tree !== null) for (const r of i.results) if (r.tree === i.tree) runs.set(r.check, [...(runs.get(r.check) ?? []), r]);
  return [...runs.values()].map((of) => {
    const last = of.at(-1)!;
    const failed = of.filter((r) => r.passed === false);
    const took = last.ms === null ? "" : ` in ${lasted(last.ms)}`;
    const says =
      last.passed === null
        ? failed.length
          ? "Failed, running again"
          : "Running"
        : last.passed
          ? failed.length
            ? "Failed, then passed"
            : last.reused
              ? "Passed, from before"
              : `Passed${took}`
          : failed.length > 1
            ? "Failed twice"
            : `Failed${took}`;
    const tone = last.passed === null ? "info" : last.passed ? (failed.length ? "warning" : "success") : "danger";
    return { ...{ check: last.check, label: last.label, tone, says }, tail: failed.at(-1)?.tail || null };
  });
}

/** How long, in the largest two units. */
export function lasted(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return s < 1 ? "under a second" : `${s} s`;
  const [h, m] = [Math.floor(s / 3600), Math.floor((s % 3600) / 60)];
  return [h && `${h} h`, m && `${m} min`, !h && s % 60 && `${s % 60} s`].filter(Boolean).join(" ");
}

const DEPLOYED: Record<Deployment["state"], { label: string; tone: Tone }> = {
  running: { label: "Not finished", tone: "warning" },
  done: { label: "Done", tone: "success" },
  failed: { label: "Checks failed", tone: "danger" },
  undone: { label: "Undone", tone: "neutral" },
  seen: { label: "Seen", tone: "neutral" },
};
export function deploymentSays(d: Deployment): { title: string; label: string; tone: Tone } {
  const to = short(d.to.commit);
  if (d.kind === "first") return { title: `${to} was here when this history began`, label: "First record", tone: "neutral" };
  if (d.kind === "outside")
    return {
      title: `Moved to ${to} outside Agent Connector`,
      label: d.authorization.kind === "stated" ? "Stated later" : "Not recorded",
      tone: d.authorization.kind === "stated" ? "neutral" : "warning",
    };
  const says = backWrong(d) ? { label: "Undone, checks failed", tone: "danger" as const } : DEPLOYED[d.state];
  return { title: d.kind === "restoration" ? `Back to ${to}` : `Deployed ${to}`, ...says };
}
/** Who did it, and on whose word. What isn't known is said to be unknown. */
export function deployedBy(d: Pick<Deployment, "by" | "authorization" | "kind">, nameOf: NameOf): string {
  const who = byName(d.by, nameOf);
  if (d.authorization.kind === "stated") return `You said later: ${who === null ? "" : `${who}. `}“${d.authorization.words}”`;
  if (d.kind === "first") return "Who put it here isn't known.";
  if (who === null) return "Who did this and on whose word isn't known.";
  return d.authorization.kind === "approved" ? `${who}, with your approval of this exact plan` : `${who}. No approval is on record`;
}
const byName = (by: By, nameOf: NameOf) => (by.kind === "session" ? nameOf(by.session) : by.kind === "owner" ? "You" : null);
/** How long nothing answered. For one seen from outside only the longest it can have been. */
export function downtime(d: Pick<Deployment, "downFrom" | "downTo" | "kind">): string | null {
  if (d.downFrom === null || d.downTo === null) return null;
  return `${d.kind === "outside" ? "at most " : ""}${lasted(d.downTo - d.downFrom)}`;
}

/**
 * The deployment that can be taken back now: the one that brought the installed version. One that was undone changed nothing,
 * and one that was taken back isn't there any more. After anything else, such as a version nobody recorded, there is none.
 * `deployments`: the newest first.
 */
export function canGoBack(deployments: readonly Deployment[]): string | null {
  const back = new Set<string>();
  for (const d of deployments) {
    if (d.state === "undone" || back.has(d.id)) continue;
    if (d.kind === "restoration" && d.state === "done" && d.restores) back.add(d.restores);
    else return d.kind === "deployment" && (d.state === "done" || d.state === "failed") ? d.id : null;
  }
  return null;
}

/** What going back loses, one line for each kind, what comes back by itself last. */
export function lossLines(lost: readonly Lost[]): Array<{ what: string; says: string; again: boolean }> {
  return lost
    .filter((l) => l.added || l.changed || l.removed || l.ongoing)
    .map((l) => ({
      what: l.what,
      says: [
        l.added && `${l.added.toLocaleString("en-US")} made since`,
        l.changed && `${l.changed.toLocaleString("en-US")} changed since`,
        l.removed && `${l.removed.toLocaleString("en-US")} deleted since would be back`,
        // Said also where nothing has come yet: what comes goes too, without another question.
        l.ongoing && (l.added || l.changed || l.removed ? "and whatever agents add until it stops" : "whatever agents add until it stops"),
      ]
        .filter(Boolean)
        .join(", "),
      again: l.again,
    }))
    .sort((a, b) => Number(a.again) - Number(b.again));
}
/** What a version's own upgrade takes out of the ledger or rewrites in it, one line for each kind. */
export function upgradeLines(upgrade: readonly Upgraded[]): Array<{ what: string; says: string }> {
  return upgrade.map((u) => ({
    what: u.what,
    says: [
      u.gone && `${u.gone.toLocaleString("en-US")} no longer there`,
      u.changed && `${u.changed.toLocaleString("en-US")} rewritten`,
      u.ongoing && "and those that come until it stops",
    ]
      .filter(Boolean)
      .join(", "),
  }));
}
export function planSays(kind: "deployment" | "restoration", p: PlanBody): string[] {
  const schema = p.schema.now === p.schema.after || p.schema.after === null ? null : `The ledger's schema goes from ${p.schema.now} to ${p.schema.after}.`;
  const aside = Object.entries(p.aside).map(([what, rows]) => `${what} (${rows.toLocaleString("en-US")})`);
  const data =
    kind === "deployment"
      ? null
      : p.mode === "code"
        ? "Only the version goes back. That version reads the ledger as it is, so the ledger stays."
        : "The ledger goes back too. What is there now is kept in a checkpoint of its own.";
  return [
    `From ${short(p.from.commit)} to ${short(p.to.commit)}.`,
    ...(data ? [data] : []),
    ...(schema ? [schema] : []),
    ...(p.settings.length ? [`These settings files go back too: ${listed(p.settings)}.`] : []),
    ...(aside.length
      ? [`That version has no place for some records that must not be forgotten. They are kept, and come back with a version that has: ${listed(aside)}.`]
      : []),
    ...(p.packages ? ["Its packages are installed first, beside the present ones."] : []),
    "Agent Connector stops for a moment, and starts again by itself.",
  ];
}

/** Settings being written, and the revision they were begun on. */
export interface SettingsDraft {
  from: number;
  now: DevelopmentSettings;
}
/** What is left of a draft once `sent` was saved as `revision`: nothing, or what was written after it was sent. */
export const afterSave = (draft: SettingsDraft | null, sent: DevelopmentSettings, revision: number): SettingsDraft | null =>
  draft === null || draft.now === sent ? null : { from: revision, now: draft.now };

/** Settings as the form has them, checked as the engine will: the first problem in words, or null. */
export function settingsProblem(s: DevelopmentSettings): string | null {
  if (s.checks.some((c) => !c.label.trim() || !c.command.trim())) return "Give each check a name and a command.";
  if (s.setup && !s.setup.command.trim()) return "Write the command that prepares a checkout, or remove it.";
  return new Set(s.checks.map((c) => c.id)).size === s.checks.length ? null : "Two checks have the same id.";
}
/** An id for a new check that none has yet. */
export function freshId(label: string, taken: ReadonlySet<string>): string {
  const base =
    label
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 30) || "check";
  for (let n = 1; ; n++) if (!taken.has(n === 1 ? base : `${base}-${n}`)) return n === 1 ? base : `${base}-${n}`;
}
