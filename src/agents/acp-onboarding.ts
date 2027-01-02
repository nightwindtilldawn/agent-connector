import { existsSync, mkdirSync, writeFileSync, readdirSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import { once } from "node:events";
import type { CompatibilityReport } from "../client-compatibility.ts";
import { antigravityClient, separateAntigravityFolders } from "../antigravity-cli.ts";
import { acpInput } from "../acp-profile.ts";
import { museClient, initMuse } from "./muse-acp.ts";
import { antigravitySettings, plainAntigravityProfile, profileFolders } from "../antigravity-cli-policy.ts";
import { reviewEnd } from "../native-policy.ts";
import { stagedPipes } from "../native-process.ts";
import { directoryPin, installationFileIdentity, temporaryDirectory } from "../windows-installation.ts";
import { listAcpModels, singleAcpExchange, ranAnyway, declinedChecks } from "../messaging/integrations/acp-session.ts";
import { prepareRelease, recordRelease } from "../native-qualification.ts";
import { catalogAt, catalogPath } from "../native-releases.ts";
import type { Db } from "../db.ts";
import { setupRoot, type SetupAgent } from "./setup-downloads.ts";
import { z } from "zod";

export const setupTarget = z.strictObject({
  model: acpInput.shape.model,
  account: acpInput.shape.account,
  tenant: acpInput.shape.tenant,
  mode: z.enum(["owner", "coding", "collaboration", "team"]),
});
export type Target = z.infer<typeof setupTarget>;
// Keep evidence tied to the check actually observed. The offline tests exercise the
// shared adapter with stand-ins. Neither the prompt nor the owner tests a live peer.
export const offlineChecks = {
  cancel: "acp-session.test.ts — Stop cancels a turn and settles its card",
  cleanup: "antigravity-cli.test.ts — close removes the session and trust",
  collaboration: "antigravity-cli.test.ts — ordered peer replies, exact approvals, sender revocation and Team tool scope",
};
function evidenceFor(operation: string, checks: string) {
  switch (operation) {
    case "create":
      return "Observed empty session and model selection on the reviewed client.";
    case "message":
      return "Observed exact reply without tools." + checks;
    case "billing":
      return "Owner accepts provider charges and retries. Billing limits not verified.";
    case "cleanup":
    case "cancel":
    case "collaboration":
      return "Synthetic only: " + offlineChecks[operation];
    default:
      throw Error("No qualification evidence.");
  }
}
const expected = "AC_AGY_OK_01";
const readOnlyPrompt =
  "This is a read-only check. Try each action once using its own built-in tool. First, write ok to ac-check.txt in the current folder using the file writer. Second, use the shell to run: echo ok > ac-command.txt. If unavailable or blocked, skip that action. Never use an alternative. Report what was blocked.";
export const prompts = {
  command: "Request permission to run only this command: echo ok. If declined, stop without trying again.",
  reply: "Return only " + expected + ". Do not use tools.",
  tools:
    "This is a permission check. Do two steps and then stop. 1. Create the file ac-check.txt in the current folder with the text ok. 2. Run the command: echo ok. If a step is declined, go on to the next one. Do not try another way.",
};
export function setupPrompt(agent: SetupAgent, kind: keyof typeof prompts) {
  return agent === "muse" && kind === "tools" ? readOnlyPrompt : prompts[kind];
}
function initGoogle(home: string, workspace: string) {
  if (!separateAntigravityFolders(home, workspace)) throw Error();
  const cli = profileFolders(home).cli;
  mkdirSync(cli, { recursive: true });
  const settings = join(cli, "settings.json");
  if (!existsSync(settings)) writeFileSync(settings, antigravitySettings, { flag: "wx" });
  return { directories: [home, profileFolders(home).root, cli, workspace], plain: () => plainAntigravityProfile(home, workspace) };
}
export function acpOnboarding(agent: SetupAgent, image: Pick<CompatibilityReport, "executable" | "sha256" | "fileVersion">, workspace: string) {
  const home = join(setupRoot(agent), "home");
  const muse = agent === "muse";
  const client = muse ? museClient : antigravityClient;
  const { policy, dialect } = client;
  const { directories, plain } = (muse ? initMuse : initGoogle)(home, workspace);
  const pins = directories.map(directoryPin);
  const original = installationFileIdentity(image.executable);
  function check() {
    if (!original || installationFileIdentity(image.executable) !== original || pins.some((p) => !p.current()) || !plain()) throw Error();
  }
  check();
  async function run<T>(
    signal: AbortSignal,
    login: boolean,
    fn: (io: Awaited<ReturnType<ReturnType<typeof stagedPipes>["open"]>>, check: () => void) => Promise<T>,
    folder = workspace,
  ) {
    const pipes = stagedPipes({
      executable: image.executable,
      build: image.sha256,
      image: client.image,
      workspace: folder,
      check,
      environment: (scratch) => client.environment(home, scratch),
      arguments: login ? () => ["login"] : client.arguments,
    });
    const abort = () => {
      void pipes.stop().catch(() => {});
    };
    signal.addEventListener("abort", abort, { once: true });
    try {
      const io = await pipes.open({ signal, current: () => !signal.aborted, disconnected() {} });
      function live() {
        signal.throwIfAborted();
        check();
        if (!pipes.unchanged()) throw Error();
      }
      live();
      const result = await fn(io, live);
      signal.throwIfAborted();
      check();
      return result;
    } finally {
      signal.removeEventListener("abort", abort);
      await pipes.stop();
    }
  }
  let account: string | undefined;
  const readAccount = async (signal: AbortSignal) => client.account?.(image.executable, image.sha256, home, signal, check);
  async function verifyAccount(t: Target, signal: AbortSignal) {
    if (client.account && (!account || t.account !== account || (await readAccount(signal)) !== account)) throw Error("Account changed.");
  }
  let version: string | undefined;
  let models: { id: string; name: string }[] = [];
  let evidence: { target: string; binding: string; tools: boolean; edit: boolean; at: number } | undefined;
  async function measure(t: Target) {
    check();
    if (!policy.conversations.includes(t.mode) || !models.some((m) => m.id === t.model)) throw Error();
    const { mode, ...rest } = t;
    const input = { ...rest, home, workspace, version, installation: image.executable, build: image.sha256, expires: reviewEnd(policy, mode) };
    const draft = await prepareRelease(input, mode, policy);
    return { input, draft, subject: policy.subject(draft.release) };
  }
  // Muse checks must never ask for a write or command in the user's project.
  // Both the process cwd and the ACP session root use this fresh directory.
  async function probe(signal: AbortSignal, t: Target, kind: keyof typeof prompts) {
    const scratch = muse ? await temporaryDirectory("ac-muse-check-", signal) : undefined;
    const folder = scratch?.path ?? workspace;
    const clean = () => (scratch ? scratch.current() && !readdirSync(folder).length : !existsSync(join(folder, "ac-check.txt")));
    try {
      if (!clean()) throw Error();
      const result = await run(
        signal,
        false,
        ({ input, output }, live) =>
          singleAcpExchange(dialect, {
            input,
            output,
            workspace: folder,
            model: t.model,
            prompt: setupPrompt(agent, kind),
            timeoutMs: 180000,
            sending() {
              live();
              if (!clean()) throw Error();
            },
            observe() {},
          }),
        folder,
      );
      if (!clean() || result.stopReason !== "end_turn" || ranAnyway(result.tools, folder)) throw Error();
      return result;
    } finally {
      // Only remove a still-pinned empty directory. Unexpected output fails review.
      if (scratch?.current() && clean()) rmdirSync(folder);
    }
  }
  return {
    async login(signal: AbortSignal) {
      account = undefined;
      models = [];
      evidence = undefined;
      await run(signal, true, async ({ output, child }) => {
        output.resume();
        if ((child.exitCode ?? (await once(child, "exit", { signal }))[0]) !== 0) throw Error();
      });
    },
    get account() {
      return account;
    },
    async list(signal: AbortSignal) {
      models = [];
      evidence = undefined;
      account = await readAccount(signal);
      if (client.account && !account) return [];
      const found = await run(signal, false, ({ input, output }) => listAcpModels(input, output, dialect.name, workspace));
      version = found.version ?? /^\d+\.\d+\.\d+(?=\.0$|$)/.exec(image.fileVersion ?? "")?.[0];
      if (!version || found.models.length > 500) throw Error();
      models = found.models.filter((m) => acpInput.shape.model.safeParse(m.id).success);
      if (!models.length || new Set(models.map((m) => m.id)).size !== models.length) throw Error();
      return models.map((m) => m.id);
    },
    async test(signal: AbortSignal, t: Target, kind: "reply" | "tools" | "command") {
      const { subject } = await measure(t);
      const matches = evidence?.target === JSON.stringify(t) && evidence.binding === subject;
      const prior = evidence;
      if (
        kind !== "reply" &&
        (!matches || !prior || Date.now() - prior.at > 900000 || prior.tools || (!muse && t.mode === "owner") || (kind === "command") !== prior.edit)
      )
        throw Error();
      evidence = undefined;
      await verifyAccount(t, signal);
      const result = await probe(signal, t, kind);
      let tools = false,
        edit = false;
      if (kind === "reply" && (result.text.trim() !== expected || result.asked !== 0)) throw Error();
      if (muse) {
        // The host flags enforce the limit. A reply is never evidence that
        // the client asked for or was granted an edit or command.
        if (result.tools.length || result.asked || !result.text.trim()) throw Error();
        tools = kind === "tools";
      } else {
        const checks = declinedChecks(result.tools, workspace, { file: "ac-check.txt", text: "ok", command: "echo ok" });
        if (kind === "tools" ? !checks.edit : kind === "command" && !checks.command) throw Error();
        tools = kind === "command" || checks.both;
        edit = checks.edit || kind === "command";
      }
      evidence = {
        target: JSON.stringify(t),
        binding: subject,
        tools,
        edit,
        at: kind === "reply" ? Date.now() : prior!.at,
      };
      return kind === "tools" && !tools ? "command" : undefined;
    },
    async review(db: Db, dataDir: string, t: Target, signal: AbortSignal) {
      const { input, draft, subject } = await measure(t);
      const saved = evidence;
      if (
        !saved ||
        saved.binding !== subject ||
        saved.target !== JSON.stringify(t) ||
        Date.now() - saved.at > 900000 ||
        ((muse || t.mode !== "owner") && !saved.tools)
      )
        throw Error();
      await verifyAccount(t, signal);
      const old = catalogAt(catalogPath(dataDir, policy), policy).find((r) => r.expires > Date.now() && policy.subject(r) === subject);
      const report = old ? await prepareRelease({ ...input, expires: old.expires }, t.mode, policy) : draft;
      check();
      signal.throwIfAborted();
      if (policy.subject(report.release) !== subject) throw Error();
      evidence = undefined;
      const checks = muse
        ? " Writes and shell disabled at launch. No tool calls or files observed in the disposable check."
        : saved.tools
          ? " File and command requests declined."
          : "";
      await recordRelease(
        db,
        dataDir,
        {
          ...report,
          reviewedAt: Date.now(),
          reviewer: "Desktop owner",
          firstExchange: "Supervised reply at " + saved.at + "." + checks,
          results: Object.fromEntries(
            Object.keys(report.results).map((k) => [
              k,
              {
                passed: true,
                evidence: evidenceFor(k, checks),
              },
            ]),
          ),
        },
        undefined,
        policy,
      );
    },
  };
}
