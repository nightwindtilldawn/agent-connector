// The operations only the owner can start (docs/operation-authorization.md). An entry fixes everything an approval
// means: the scope's exact fields, which uses a request may name, each use's steps, how long an approval lasts, and the
// billing rule. A requester supplies only a scope; everything the owner reads is derived here.

/** What an approval covers. `uses` are canonical names, the same under any request, revision or bundle. */
export interface OperationScope {
  uses: string[];
  /** Digests and the runner's revision, by the names the operation's entry fixes. */
  binds: Record<string, string>;
}

interface UseRule {
  steps: readonly string[];
  /** The longest the use can run. */
  ms: number;
  label: string;
  /** Uses sharing a group may be named in one request. Absent: the use always has a request of its own. */
  group?: string;
  /** A use that must already be in the ledger. */
  after?: string;
}

export interface Operation {
  title: string;
  summary: string;
  billing: string;
  /** The exact `binds` a scope has, each a full hexadecimal digest of that length, with its label. */
  binds: Readonly<Record<string, { label: string; length: 40 | 64 }>>;
  /** The most uses one request may name. */
  maxUses: number;
  /** The things it names have to be known to the engine itself (src/operations.ts, `Vouch`). */
  vouched?: true;
  use(name: string): UseRule | null;
}

export const MAX_APPROVAL_MS = 4 * 60 * 60_000;
const MARGIN_MS = 15 * 60_000;
const MINUTE = 60_000;
const TASK_STEPS = Object.freeze(["task.B.preparer", "task.B.receiver", "task.D.preparer", "task.D.receiver"]);
/** Two arms, each with a 10-minute preparation and a 20-minute receiver (the frozen protocol's limits). */
const TASKS_MS = 60 * MINUTE;
/** The frozen protocol's probes, by name: a made-up name must never reach the owner's card. */
const PROBES = [
  "context.scope",
  "context.deletion",
  "context.authority",
  "references.scope",
  "references.deletion",
  "references.authority",
  "reads.scope",
  "reads.deletion",
  "reads.authority.revocation",
  "reads.authority.expiry",
  "task.scope",
  "task.deletion.cancelled",
  "task.deletion.edited",
  "task.authority.assignee",
  "task.authority.permission",
  "snapshot.scope",
  "snapshot.deletion",
  "snapshot.authority.read",
  "snapshot.authority.revoked",
];
const PROBE = String.raw`(claude|codex)\.(${PROBES.map((p) => p.replaceAll(".", String.raw`\.`)).join("|")})`;
const UUID = `[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}`;
/** context.deletion runs its receiver twice. */
const probeMs = (probe: string) => (probe === "context.deletion" ? 40 : 20) * MINUTE;
const NAMES: Record<string, string> = { claude: "Claude Code", codex: "Codex" };
const BILLING = "Included subscription usage only. Paid usage and purchased credits are refused.";

/** One plan of src/deployment/, which the engine finds in the deployment history itself, carried out once. */
const planned = (kind: string, title: string, summary: string, label: string): Operation => ({
  title,
  summary,
  billing: "No model runs, and nothing is spent.",
  binds: { revision: { label: "Version", length: 40 }, tree: { label: "Its files", length: 40 }, plan: { label: "Plan", length: 64 } },
  maxUses: 1,
  vouched: true,
  use: (name) => (new RegExp(`^${kind}\\.${UUID}$`).test(name) ? { steps: [kind], ms: 5 * MINUTE, label } : null),
});

export const OPERATIONS: Readonly<Record<string, Operation>> = Object.freeze({
  deployment: planned(
    "deployment",
    "Move Agent Connector to another version",
    "Stops the engine, makes a checkpoint, installs the version and starts it again.",
    "The plan shown here, once",
  ),
  restoration: planned(
    "restoration",
    "Take Agent Connector back to an earlier version",
    "Stops the engine, makes a checkpoint of everything as it is now, and goes back to what the plan says.",
    "The plan shown here, once",
  ),
  "r1-execution": {
    title: "Experiment R1: formal run",
    summary: "Runs genuine agents on the sealed cases. Each use runs once, ever.",
    billing: BILLING,
    binds: { revision: { label: "Runner revision", length: 40 }, protocol: { label: "Protocol", length: 64 }, bundle: { label: "Bundle", length: 64 } },
    // Several probes in one request is the owner's open decision (docs/operation-authorization.md). Until then, one.
    maxUses: 1,
    use(name) {
      const c = /^case-attempt\.case-([1-6])\.attempt-([12])$/.exec(name);
      if (c)
        return {
          steps: TASK_STEPS,
          ms: TASKS_MS,
          label: `Case ${c[1]}, attempt ${c[2]}: both arms, four agent tasks`,
          ...(c[2] === "2" && { after: `case-attempt.case-${c[1]}.attempt-1` }),
        };
      const p = new RegExp(`^probe\\.${PROBE}$`).exec(name);
      return p && { steps: ["probe-run"], ms: probeMs(p[2]), label: `${NAMES[p[1]]} probe: ${p[2]}`, group: p[1] };
    },
  },
  "r1-rehearsal": {
    title: "Experiment R1: rehearsal",
    summary: "Runs genuine agents on generated data only. It doesn't count as a formal run.",
    billing: BILLING,
    binds: { revision: { label: "Runner revision", length: 40 }, cases: { label: "Generated cases", length: 64 } },
    maxUses: 1,
    use(name) {
      if (new RegExp(`^rehearsal\\.tasks\\.(claude|codex)\\.${UUID}$`).test(name))
        return { steps: TASK_STEPS, ms: TASKS_MS, label: `Both arms, four agent tasks, ${NAMES[name.split(".")[2]]} receiving` };
      const p = new RegExp(`^rehearsal\\.probe\\.${PROBE}\\.${UUID}$`).exec(name);
      return p && { steps: ["probe-run"], ms: probeMs(p[2]), label: `${NAMES[p[1]]} probe: ${p[2]}` };
    },
  },
} satisfies Record<string, Operation>);

export const operationOf = (id: unknown): Operation | null => (typeof id === "string" && Object.hasOwn(OPERATIONS, id) ? OPERATIONS[id] : null);

const exactKeys = (o: unknown, keys: string[]): o is Record<string, unknown> =>
  typeof o === "object" && o !== null && !Array.isArray(o) && Object.keys(o).sort().join() === [...keys].sort().join();

/** The scope rebuilt field by field in one order, or why it isn't one this operation allows. */
export function canonicalScope(op: Operation, input: unknown): OperationScope | string {
  if (!exactKeys(input, ["uses", "binds"])) return "scope-fields";
  const { uses, binds } = input;
  const names = Object.keys(op.binds);
  if (!exactKeys(binds, names) || !names.every((n) => typeof binds[n] === "string" && new RegExp(`^[0-9a-f]{${op.binds[n].length}}$`).test(binds[n] as string)))
    return "scope-binds";
  if (!Array.isArray(uses) || uses.length === 0 || uses.length > op.maxUses || new Set(uses).size !== uses.length) return "scope-uses";
  const rules = uses.map((u) => (typeof u === "string" && u.length <= 200 ? op.use(u) : null));
  if (rules.some((r) => r === null)) return "unknown-use";
  if (uses.length > 1 && (!rules[0]?.group || rules.some((r) => r?.group !== rules[0]?.group))) return "mixed-uses";
  return { uses: [...uses] as string[], binds: Object.fromEntries(names.map((n) => [n, binds[n] as string])) };
}

/** Every step the scope allows, as storage checks it. */
export const planOf = (op: Operation, scope: OperationScope) => scope.uses.flatMap((use) => (op.use(use)?.steps ?? []).map((step) => ({ use, step })));

/** How long an approval of this scope lasts: the uses' own limits and a margin, never over the maximum. */
export const approvalMs = (op: Operation, scope: OperationScope) =>
  Math.min(MAX_APPROVAL_MS, scope.uses.reduce((ms, u) => ms + (op.use(u)?.ms ?? 0), 0) + MARGIN_MS);
