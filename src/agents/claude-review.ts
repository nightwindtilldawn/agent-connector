// Local operator diagnostic. Neither the plugin session registry nor a separate
// Claude control process authenticates the other. Never emit their identifiers.
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { claudeReviewRecipient } from "../live.ts";
import { DatabaseSync } from "node:sqlite";
import { config as settings } from "../config.ts";
import { existsSync } from "node:fs";
import { dedicatedConfigDir, personalSubscription } from "./claude-controls.ts";
import { diagnosticEnvironment, statusArgs, usageArgs, withClaudeDiagnostics } from "./claude-diagnostics.ts";
import { startJsonProcess } from "../quotas.ts";
import { subscriptionGaps } from "../review-preflight.ts";
import { claudeWindows, requestClaudeUsage } from "./claude-quota.ts";

type Status = Record<string, unknown>;
const present = (s: unknown) => typeof s === "string" && !!s.trim();

export function claudeReviewSignals(before: Status, after: Status, message: any, now = Date.now()) {
  const response = message?.response;
  const data = response?.response;
  const authenticated = personalSubscription(before) && personalSubscription(after);
  const stable =
    authenticated &&
    present(before.email) &&
    present(before.orgId) &&
    before.email === after.email &&
    before.orgId === after.orgId &&
    before.accountUuid === after.accountUuid &&
    before.subscriptionType === after.subscriptionType;
  const ok = stable && response?.subtype === "success" && data?.rate_limits_available === true && data.subscription_type === before.subscriptionType;
  const limits = ok ? data.rate_limits : undefined;
  const extra = limits?.extra_usage?.is_enabled;
  const windows = claudeWindows(limits);
  const windowStatus =
    !windows || !["session", "weekly"].every((id) => windows.some((w) => w.id === id)) || windows.some((w) => !w.resetAt || w.resetAt <= now)
      ? "unknown"
      : windows.some((w) => w.usedPercent >= 100)
        ? "exhausted"
        : "headroom";
  const keySourceExplicitlyNone = stable && before.apiKeySource === "none" && after.apiKeySource === "none";
  return {
    authenticated,
    stableLabelAndOrganization: stable,
    keySourceExplicitlyNone,
    extraUsage: extra === false ? "disabled" : extra === true ? "enabled" : "unknown",
    windows: windowStatus,
    // A quota percentage does not say how many tokens the review will consume.
    allowanceCoversReview: "unverified",
    gaps: subscriptionGaps({
      activeSubscription: stable,
      firstParty: stable,
      apiKey: keySourceExplicitlyNone ? false : undefined,
      extraUsage: typeof extra === "boolean" ? extra : undefined,
    }),
  };
}

async function removeScratch(parent: string, root: string) {
  if (dirname(root) !== parent || (await realpath(root)) !== root) throw Error();
  await rm(root, { recursive: true, maxRetries: 3 });
}

async function dedicatedSignals(checkedExecutable: () => Promise<string>) {
  const config = await dedicatedConfigDir();
  const parent = await realpath(tmpdir());
  const root = await mkdtemp(join(parent, "ac-review-read-"));
  try {
    for (const sub of ["cwd", "profile", "temp"]) await mkdir(join(root, sub));
    const cwd = join(root, "cwd");
    const env = { ...diagnosticEnvironment(root), CLAUDE_CONFIG_DIR: config };
    const checked = async () => {
      if ((await dedicatedConfigDir()) !== config) throw Error();
      return checkedExecutable();
    };
    const status = async (): Promise<Status> =>
      JSON.parse((await promisify(execFile)(await checked(), statusArgs, { env, cwd, windowsHide: true, timeout: 15000, maxBuffer: 65536 })).stdout);
    const before = await status();
    if (!personalSubscription(before)) return { authenticated: false };
    const proc = startJsonProcess([await checked()], [...usageArgs], { env, inheritEnv: false, cwd });
    try {
      const response = await requestClaudeUsage(proc);
      const after = await status();
      await checked();
      return { diagnosticContractsVerified: true, ...claudeReviewSignals(before, after, response) };
    } finally {
      proc.close();
    }
  } finally {
    await removeScratch(parent, root);
  }
}

export async function guardedDiagnostic(
  recipient: () => Promise<string | undefined>,
  qualify: () => Promise<{ exe: string; build: { sha256: string } }>,
  read: (checkedExecutable: () => Promise<string>) => Promise<unknown>,
) {
  const original = await recipient().catch(() => undefined);
  if (!original) return { reason: "session-unverified" };
  const pin = await qualify().catch(() => undefined);
  if (!pin) return { reason: "unqualified-executable" };
  const checked = async () => {
    if ((await recipient()) !== original) throw Error();
    const current = await qualify();
    if (current.exe !== pin.exe || current.build.sha256 !== pin.build.sha256) throw Error();
    return pin.exe;
  };
  try {
    await checked();
    const dedicated = await read(checked);
    await checked();
    return { reason: "queue-cannot-bind-execution", dedicated };
  } catch {
    return { reason: "diagnostic-or-binding-unavailable" };
  }
}

export async function diagnoseClaudeReview(session: string) {
  const recipient = () => claudeReviewRecipient(session);
  const run = async () => {
    const original = await recipient().catch(() => undefined);
    if (!original) return { reason: "session-unverified" };
    return withLedger((db) =>
      withClaudeDiagnostics(db, async (_report, qualify) =>
        guardedDiagnostic(async () => ((await recipient()) === original ? original : undefined), qualify, dedicatedSignals),
      ),
    );
  };
  const result = await run().catch(() => ({ reason: "unqualified-executable" }));
  return {
    ...result,
    // The plugin queues after handoff. It has no at-execution auth or billing callback.
    sessionAuthentication: "unverified",
    paidFallback: "unverified",
    dedicatedReason: "no-operation-bound-subscription-proof",
  };
}

async function withLedger<T>(use: (db: DatabaseSync) => Promise<T>) {
  const path = join(settings.dataDir, "ledger.db");
  if (!existsSync(path)) throw Error("No current ledger.");
  const db = new DatabaseSync(path);
  try {
    return await use(db);
  } finally {
    db.close();
  }
}

if (import.meta.main) {
  const [id, ...rest] = process.argv.slice(2);
  if (id === "--offline-check" && !rest.length) {
    const report = await withLedger((db) => withClaudeDiagnostics(db, async (report) => report)).catch(() => undefined);
    console.log(JSON.stringify(report ?? { reason: "diagnostics-unavailable" }));
    process.exitCode = report?.status && report.quota ? 0 : 2;
  } else {
    if (!id || rest.length || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id)) throw Error("Provide one Claude session UUID.");
    console.log(JSON.stringify(await diagnoseClaudeReview(id)));
    process.exitCode = 2;
  }
}
