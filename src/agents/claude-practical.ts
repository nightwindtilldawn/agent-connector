// Only the local owner-side operator may eventually supply a review grant.
// No CLI flag, settings file, environment variable or Registry entry enables this.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { stopTree } from "../knowledge/process-tree.ts";
import { mkdtemp, mkdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";
import type { Db } from "../db.ts";
import { CLAUDE_READ_MODEL, isolatedClaudeEnvironment, installedClaudeExecutable } from "../knowledge/claude-read-launch.ts";
import { dedicatedConfigDir, personalSubscription, requireNoLocalClaudePolicy, subscriptionLimitRefusal } from "../knowledge/claude-subscription.ts";
import { startJsonProcess } from "../quotas.ts";
import { executePracticalReview, reviewDigest, type PracticalTarget, type ReviewOutcome, type CurrentSubscription } from "../practical-review.ts";

const activated = false;
const builtins = ["agents-md", "privacy", "plugin-authoring", "flag-gate", "flag", "verbs"];
function settings() {
  return {
    disableClaudeAiConnectors: true,
    disableAllHooks: true,
    fastMode: false,
    fastModePerSessionOptIn: true,
    enabledPlugins: Object.fromEntries(builtins.map((name) => ["cc-plugin-" + name + "@builtin", false])),
  };
}
export const practicalModel = CLAUDE_READ_MODEL;
export function reviewArgs(session: string) {
  return [
    "--restricted",
    "--setting-sources",
    "",
    "--disable-slash-commands",
    "--settings",
    JSON.stringify(settings()),
    "--no-session-persistence",
    "--strict-mcp-config",
    "--mcp-config",
    '{"mcpServers":{}}',
    "--tools",
    "",
    "--permission-mode",
    "dontAsk",
    "--session-id",
    session,
    "--model",
    practicalModel,
    "--max-turns",
    "1",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    "-p",
  ];
}
export function reviewEnvironment(root: string, systemRoot: string) {
  return {
    ...isolatedClaudeEnvironment(root, systemRoot),
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
    CLAUDE_CODE_DISABLE_FAST_MODE: "1",
    CLAUDE_CODE_MAX_RETRIES: "0",
  };
}
type Frame = Record<string, any>;
type Client = ReturnType<typeof startJsonProcess>;

// Reject contradictory optional markers even when the authoritative controls
// below report first-party subscription use. Absence here proves nothing.
function conflictingMarkers(frame: Frame) {
  if (!frame || typeof frame !== "object" || Array.isArray(frame)) return true;
  return (
    ("apiKeySource" in frame && frame.apiKeySource !== "none") ||
    ("tokenSource" in frame && frame.tokenSource !== "claude.ai") ||
    ("apiProvider" in frame && frame.apiProvider !== "firstParty") ||
    ("authMethod" in frame && frame.authMethod !== "claude.ai") ||
    ("loggedIn" in frame && frame.loggedIn !== true) ||
    ("served_by_anthropic" in frame && frame.served_by_anthropic !== true) ||
    ("fast_mode_state" in frame && frame.fast_mode_state !== "off") ||
    ["fastMode", "is_using_overage", "overage_enabled", "isUsingOverage", "overageEnabled"].some((key) => key in frame && frame[key] !== false) ||
    ("extra_usage" in frame && frame.extra_usage?.is_enabled !== false) ||
    frame.spend_limit != null
  );
}
// Only descend through the known usage envelopes. Fail closed on repeated
// nesting instead of traversing arbitrary provider data.
function usageConflict(frame: Frame, depth: number): boolean {
  return (
    depth > 2 ||
    conflictingMarkers(frame) ||
    frame.error != null ||
    (frame.errors != null && (!Array.isArray(frame.errors) || frame.errors.length > 0)) ||
    ("is_error" in frame && frame.is_error !== false) ||
    ("extra_usage" in frame && usageConflict(frame.extra_usage, depth + 1)) ||
    ("usage" in frame && usageConflict(frame.usage, depth + 1))
  );
}
const conflicts = (frame: Frame) => usageConflict(frame, 0);
function account(status: Frame) {
  if (conflicts(status)) return;
  if (!personalSubscription(status) || typeof status.email !== "string" || !status.email.trim() || typeof status.orgId !== "string" || !status.orgId.trim())
    return;
  return reviewDigest(JSON.stringify([status.email, status.orgId, status.subscriptionType]));
}

export function reviewConfigurationValid(config: Frame) {
  const applied = config.applied;
  return (
    !conflicts(config) &&
    !conflicts(applied) &&
    config.served_settings_state === "ineligible" &&
    isDeepStrictEqual(config.effective, settings()) &&
    isDeepStrictEqual(config.sources, [{ source: "flagSettings", settings: settings() }]) &&
    applied?.apiProvider === "firstParty" &&
    applied.model === practicalModel &&
    applied.advisor === null &&
    applied.ultracode === false &&
    applied.ultracodeRequested === false
  );
}

function loginGeneration(status: Frame) {
  const id = account(status);
  if (
    !id ||
    typeof status.configDirectory !== "string" ||
    !status.configDirectory.trim() ||
    typeof status.accountUuid !== "string" ||
    !status.accountUuid.trim() ||
    typeof status.loginExpiresAt !== "string" ||
    !(Date.parse(status.loginExpiresAt) > Date.now())
  )
    return;
  return reviewDigest(JSON.stringify([id, status.configDirectory, status.loginExpiresAt, status.accountUuid]));
}

// A control response must come from the same isolated child, before any user
// message. Require explicit evidence even when all the flags looked right.
export function currentClaudeSubscription(
  target: PracticalTarget,
  proc: Pick<Client, "pid" | "launchedWith">,
  status: Frame,
  init: Frame,
  config: Frame,
  usage: Frame,
  now = Date.now(),
): CurrentSubscription | undefined {
  const a = init.account;
  const pid = proc.pid;
  const generation = loginGeneration(status);
  if ([init, a, usage, usage.rate_limits].some(conflicts)) return;
  if (
    !generation ||
    generation !== target.generation ||
    !proc.launchedWith(target.profile.installation, reviewArgs(target.session)) ||
    [init, config, usage].some((frame) => "session_id" in frame && frame.session_id !== target.session) ||
    !pid ||
    !Number.isSafeInteger(pid) ||
    pid <= 0 ||
    init.pid !== pid ||
    init.claude_code_version !== target.profile.harnessVersion ||
    init.fast_mode_state !== "off" ||
    init.session_state !== "idle" ||
    init.current_permission_mode !== "dontAsk" ||
    init.work_in_flight?.busy !== false ||
    init.work_in_flight.background_tasks !== 0 ||
    init.work_in_flight.session_crons !== 0 ||
    !reviewConfigurationValid(config) ||
    target.model !== practicalModel ||
    !Array.isArray(init.models) ||
    !init.models.some((m: Frame) => m?.value === target.model)
  )
    return;
  const id = account(status);
  if (
    !id ||
    id !== target.account ||
    !a ||
    a.apiKeySource !== "none" ||
    a.apiProvider !== "firstParty" ||
    a.tokenSource !== "claude.ai" ||
    a.email !== status.email ||
    a.orgId !== status.orgId ||
    ("accountUuid" in a && a.accountUuid !== status.accountUuid) ||
    ("loginExpiresAt" in a && a.loginExpiresAt !== status.loginExpiresAt) ||
    a.subscriptionType !== status.subscriptionType ||
    usage.subscription_type !== status.subscriptionType ||
    usage.rate_limits_available !== true
  )
    return;
  const limits = usage.rate_limits;
  if (limits?.extra_usage?.is_enabled !== false) return;
  // The initial profile is personal Pro/Max, standard Sonnet only.
  const windows = [limits.five_hour, limits.seven_day];
  if (limits.seven_day_sonnet != null) windows.push(limits.seven_day_sonnet);
  if (limits.limits != null) {
    if (!Array.isArray(limits.limits)) return;
    for (const row of limits.limits) {
      if (conflicts(row) || row?.kind !== "weekly_scoped" || typeof row.scope?.model?.id !== "string") return;
      const family = row.scope.model.id.toLowerCase();
      if (family === "sonnet" || family === practicalModel) windows.push({ utilization: row.percent, resets_at: row.resets_at });
      else if (!/^(claude-)?(opus|haiku|fable|mythos)(-|$)/.test(family)) return;
    }
  }
  if (windows.length === 2) return; // Absence cannot establish model entitlement.
  let until = Math.min(now + 60000, Date.parse(status.loginExpiresAt));
  let exhausted = false;
  for (const w of windows) {
    if (conflicts(w)) return;
    const reset = typeof w?.resets_at === "string" ? Date.parse(w.resets_at) : NaN;
    if (!Number.isFinite(reset) || reset <= now || !Number.isFinite(w.utilization) || w.utilization < 0 || w.utilization > 100) return;
    until = Math.min(until, reset);
    if (w.utilization >= 100) exhausted = true;
  }
  return {
    account: id,
    session: target.session,
    generation,
    model: config.applied.model,
    firstParty: true,
    active: true,
    extraUsage: false,
    fast: false,
    alternateRoute: false,
    quota: exhausted ? "exhausted" : "available",
    until,
  };
}

async function control(proc: Client, subtype: string, session: string) {
  const id = randomUUID();
  proc.send({ type: "control_request", request_id: id, request: { subtype, ...(subtype === "get_usage" ? { skip_behaviors: true } : {}) } });
  const m = await proc.next(() => true, Date.now() + 10000);
  if (m?.type !== "control_response" || m.response?.request_id !== id || m.response.subtype !== "success") throw Error();
  if ([m, m.response].some((frame) => conflicts(frame) || ("session_id" in frame && frame.session_id !== session))) throw Error();
  return m.response.response;
}

export async function readReviewResult(proc: Pick<Client, "next">, session: string, current: () => boolean, deadline: number): Promise<ReviewOutcome> {
  const incomplete: ReviewOutcome = { state: "incomplete", reason: "unverified-result" };
  let initialized = false;
  let answer: string | undefined;
  while (current() && Date.now() < deadline) {
    const m = await proc.next(() => true, Math.min(deadline, Date.now() + 500));
    if (!current() || Date.now() >= deadline) return incomplete;
    if (!m) continue;
    if (m.session_id !== session) return incomplete;
    if ((m.type === "assistant" || m.type === "result") && (m.error === "rate_limit" || m.error?.type === "rate_limit_error"))
      return conflictingMarkers(m) ? incomplete : { state: "paused", reason: "quota" };
    if (conflicts(m)) return incomplete;
    if (m.type === "rate_limit_event") {
      if (conflicts(m.rate_limit_info)) return incomplete;
      const reason = subscriptionLimitRefusal(m.rate_limit_info);
      if (reason === "limit-rejected") return { state: "paused", reason: "quota" };
      if (reason) return incomplete;
      continue;
    }
    if (!initialized) {
      if (m.type === "system" && m.subtype === "ui_invalidate") continue;
      if (
        m.type !== "system" ||
        m.subtype !== "init" ||
        m.model !== practicalModel ||
        m.permissionMode !== "dontAsk" ||
        m.apiKeySource !== "none" ||
        m.fast_mode_state !== "off" ||
        ![m.tools, m.plugins, m.mcp_servers, m.skills, m.slash_commands, m.additional_directories].every((a) => Array.isArray(a) && a.length === 0)
      )
        return incomplete;
      initialized = true;
      continue;
    }
    if (m.type === "assistant" && !m.error) {
      const msg = m.message;
      if (
        conflicts(msg) ||
        answer !== undefined ||
        m.parent_tool_use_id !== null ||
        msg?.model !== practicalModel ||
        msg.role !== "assistant" ||
        !Array.isArray(msg.content) ||
        msg.content.length !== 1 ||
        msg.content[0]?.type !== "text" ||
        typeof msg.content[0].text !== "string" ||
        !msg.content[0].text.trim() ||
        (msg.stop_reason != null && msg.stop_reason !== "end_turn")
      )
        return incomplete;
      answer = msg.content[0].text;
      continue;
    }
    if (
      m.type === "result" &&
      m.subtype === "success" &&
      m.is_error === false &&
      m.num_turns === 1 &&
      m.stop_reason === "end_turn" &&
      isDeepStrictEqual(Object.keys(m.modelUsage ?? {}), [practicalModel]) &&
      !conflicts(m.modelUsage[practicalModel]) &&
      m.result === answer &&
      m.fast_mode_state === "off" &&
      typeof m.result === "string" &&
      m.result.trim()
    )
      return { state: "complete", text: m.result };
    return incomplete;
  }
  return incomplete;
}

async function cleanup(root: string, parent: string, proc?: Client) {
  try {
    if (proc) {
      if (proc.alive() && proc.pid) {
        if (!(await stopTree(proc.pid, proc.stopped))) return false;
      } else if (!(await Promise.race([proc.stopped.then(() => true), new Promise<boolean>((done) => setTimeout(() => done(false), 5000).unref())])))
        return false;
    }
    if (dirname(root) !== parent || (await realpath(root)) !== root) return false;
    await rm(root, { recursive: true, maxRetries: 4 });
    return true;
  } catch {
    return false;
  }
}

async function openReview(target: PracticalTarget, live: () => boolean) {
  const parent = await realpath(tmpdir());
  const root = await mkdtemp(join(parent, "ac-private-review-"));
  let child: Client | undefined;
  try {
    for (const sub of ["profile", "temp", "cwd"]) await mkdir(join(root, sub));
    const cwd = join(root, "cwd");
    const config = await dedicatedConfigDir();
    const env = { ...reviewEnvironment(root, process.env.SystemRoot!), CLAUDE_CONFIG_DIR: config };
    const args = reviewArgs(target.session);
    const checked = async () => {
      if (!live() || (await dedicatedConfigDir()) !== config) throw Error();
      await requireNoLocalClaudePolicy(env, cwd);
      // The exact review installation and build have their own six current
      // Registry observations. Memory profile registration cannot grant review.
      const { exe, sha256 } = await installedClaudeExecutable();
      if (
        sha256 !== target.profile.build ||
        exe !== target.profile.installation ||
        target.profile.installationIdentity !== reviewDigest(JSON.stringify([exe, config, sha256])) ||
        !live()
      )
        throw Error();
      return exe;
    };
    const status = async (): Promise<Frame> => {
      const result = JSON.parse(
        (
          await promisify(execFile)(await checked(), [...args.slice(0, args.indexOf("--no-session-persistence")), "auth", "status", "--json"], {
            cwd,
            env,
            windowsHide: true,
            timeout: 10000,
            maxBuffer: 65536,
          })
        ).stdout,
      );
      if (
        account(result) !== target.account ||
        result.configDirectory !== config ||
        !personalSubscription(result) ||
        loginGeneration(result) !== target.generation
      )
        throw Error();
      return result;
    };
    const before = await status();
    const proc = startJsonProcess([await checked()], args, { cwd, env, inheritEnv: false });
    child = proc;
    let sent = false;
    const current = () => live() && proc.alive() && Date.parse(before.loginExpiresAt) > Date.now();
    return {
      current,
      async inspect() {
        const init = await control(proc, "initialize", target.session);
        const config = await control(proc, "get_settings", target.session);
        if (!current() || !reviewConfigurationValid(config)) return;
        const after = await status();
        if (!isDeepStrictEqual(before, after) || !current()) return;
        const usage = await control(proc, "get_usage", target.session);
        if (!proc.pid || !current()) return;
        return currentClaudeSubscription(target, proc, after, init, config, usage);
      },
      async sendOnce(content: string, valid: () => boolean): Promise<ReviewOutcome> {
        if (sent || !current() || !valid()) throw Error();
        sent = true;
        proc.send({ type: "user", session_id: target.session, parent_tool_use_id: null, message: { role: "user", content } });
        return readReviewResult(proc, target.session, valid, Math.min(target.expires, Date.now() + 120000));
      },
      close: () => cleanup(root, parent, proc),
    };
  } catch {
    if (!(await cleanup(root, parent, child))) throw new Error("Reviewer cleanup unverified");
    throw Error();
  }
}

// Inputs are owner-side, never read from an agent. No live adapter is
// registered. Changing the gate requires a separately reviewed release.
export async function practicalClaudeReview(
  db: Db,
  target: PracticalTarget,
  content: string,
  authorized: (target: PracticalTarget) => boolean,
): Promise<ReviewOutcome> {
  if (!activated) return { state: "blocked", reason: "disabled" };
  const p = target.profile;
  if (
    p.id !== "claude-practical-review" ||
    p.provider !== "claude" ||
    p.harness !== "Claude Code" ||
    p.executionEnvironment !== "dedicated" ||
    p.configuration !== reviewDigest(JSON.stringify([settings(), practicalModel, target.account, target.generation])) ||
    target.model !== practicalModel ||
    !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(target.session)
  )
    return { state: "blocked", reason: "profile" };
  return executePracticalReview(db, target, content, authorized, openReview);
}
