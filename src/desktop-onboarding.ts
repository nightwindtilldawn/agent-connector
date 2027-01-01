import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { z } from "zod";
import type { Db } from "./db.ts";
import { localPath } from "./native-policy.ts";
import type { NativeReleases } from "./native-releases.ts";
import { acpOnboarding, offlineChecks, setupTarget, setupPrompt } from "./agents/acp-onboarding.ts";
import { setupImage, type SetupAgent } from "./agents/setup-downloads.ts";

import { acpReleases, type AcpOptions } from "./installed-acp.ts";
import { museClient } from "./agents/muse-acp.ts";
export function additionalReleases(antigravity: NativeReleases, options: AcpOptions) {
  return { antigravity, muse: acpReleases(museClient, options, options.registry) };
}
const action = z.enum(["check", "download", "login", "models", "reply", "tools", "command", "review"]);
const request = z.strictObject({
  agent: z.enum(["antigravity", "muse"]),
  action,
  revision: z.string().optional(),
  ticket: z.string().uuid().optional(),
  workspace: localPath.optional(),
  target: setupTarget.optional(),
});
type State = { ticket: string; workspace?: string; build: string; session?: ReturnType<typeof acpOnboarding> };
export function desktopOnboarding(db: Db, dataDir: string, lists: Record<SetupAgent, NativeReleases>, changed: () => void) {
  const states = new Map<SetupAgent, State>();
  let running: AbortController | undefined;
  let task: Promise<unknown> | undefined;
  let stopping = false;
  async function handle(raw: unknown, confirm: (title: string, detail: string) => Promise<boolean>) {
    const req = request.parse(raw);
    const { agent, action, workspace, target } = req;
    if (stopping || running) throw Error();
    const cancel = new AbortController();
    running = cancel;
    const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(300000)]);
    const approve = async (title: string, detail: string) => {
      if (!(await confirm(title, detail))) throw Error("cancelled");
      states.delete(agent);
      signal.throwIfAborted();
    };
    async function work() {
      const title = agent === "antigravity" ? "Antigravity CLI" : "Muse Code";
      if (action === "check" || action === "download") {
        states.delete(agent);
        if (action === "download")
          await approve(
            "Download " + title + "?",
            "Download a private Windows copy from the publisher and verify its signature. This does not start a session or change your PATH.",
          );
        const image = await setupImage(db, agent, action === "download", signal);
        signal.throwIfAborted();
        if (!image) return { missing: true };
        const ticket = randomUUID();
        const build = image.sha256;
        const info = { ticket, version: image.fileVersion, installation: image.executable };

        if (!workspace || realpathSync.native(workspace) !== workspace) throw Error();
        states.set(agent, { ticket, build, workspace, session: acpOnboarding(agent, image, workspace) });
        return info;
      }
      const current = states.get(agent);
      if (!current?.session || current.ticket !== req.ticket || current.workspace !== workspace) throw Error();
      const session = current.session;
      const binding =
        title +
        "\n" +
        workspace +
        "\nBuild " +
        current.build +
        (agent === "antigravity" ? "\nWindows shares this CLI sign-in across sessions." : "") +
        (agent === "muse"
          ? "\nChecks the browser account label. Connector cannot confirm plan coverage. File writes and shell commands are disabled in Muse sessions."
          : "\nConnector cannot verify the paying account or detect account changes.");
      const ticket = randomUUID();
      let models: string[] | undefined;
      let next: string | undefined;
      if (action === "login" || action === "models") {
        await approve(
          action === "login" ? "Sign in to " + title + "?" : "Read available models?",
          binding + "\nThis starts the checked client and contacts the provider. No prompt is sent.",
        );
        if (action === "login") await session.login(signal);
        else models = await session.list(signal);
      } else {
        if (!target) throw Error();
        const subject = binding + "\nAccount label " + target.account + " · " + target.tenant + "\nModel " + target.model + " · " + target.mode;
        if (action === "review") {
          const peer = target.mode === "team" || target.mode === "collaboration";
          const coding = agent !== "muse" && (target.mode === "team" || target.mode === "coding");
          await approve(
            "Record this session review?",
            subject +
              "\nLive checks covered model selection and a reply" +
              (agent === "muse"
                ? ". The read-only test reported no tools and left the test folder empty."
                : target.mode === "owner"
                  ? "."
                  : " plus declined edit and command requests.") +
              "\nAccept these synthetic checks? They used stand-ins, without live peer access.\n" +
              offlineChecks.cancel +
              "\n" +
              offlineChecks.cleanup +
              (peer ? "\n" + offlineChecks.collaboration : "") +
              "\nYou accept provider charges, including retries. Connector cannot cap them. Ordinary workspace reads need no card." +
              (peer ? " Approved agents may initiate billable turns. Each outbound Connector tool needs approval." : "") +
              (coding ? " Approve each edit and command. Commands run as you, even outside this folder." : "") +
              (target.mode === "team" ? " This enables Team tools for leadership, work and review. Roles are separate." : "") +
              "\nReview lasts up to seven days for new setups. Trust, billing settings and startup stay separate.",
          );
          await session.review(db, dataDir, target, signal);
          return { reviewed: true };
        }
        await approve(
          "Send one potentially billable test?",
          subject +
            "\nThe client can retry. Every request may cost money. This check declines all requested tools. " +
            (agent === "muse" ? "The test runs in a fresh, empty folder." : "The client runs as you and can read this folder.") +
            "\n\n" +
            setupPrompt(agent, action),
        );
        next = await session.test(signal, target, action);
      }
      signal.throwIfAborted();
      states.set(agent, { ...current, ticket });
      return { ticket, models, next, account: session.account };
    }
    try {
      const list = lists[agent];
      if (!req.revision || !list.setup) throw Error();
      return await list.setup(req.revision, work, action === "review");
    } catch (error) {
      if (error instanceof Error && error.message === "cancelled") return { cancelled: true };
      throw error;
    } finally {
      running = undefined;
      changed();
    }
  }
  // Only the owning desktop has this private pipe. Neither the HTTP API nor an agent accepts evidence.
  function listen(message: unknown) {
    const envelope = z.object({ type: z.literal("settings-setup"), id: z.string().uuid(), payload: z.unknown() }).safeParse(message);
    if (!envelope.success || !process.connected || stopping) return;
    const { id, payload } = envelope.data;
    const send = (data: object) => {
      if (process.connected) process.send?.({ ...data, id }, () => {});
    };
    if (running) {
      send({ type: "setup-result", error: "Please wait for the current operation." });
      return;
    }
    const confirm = (title: string, detail: string) =>
      new Promise<boolean>((resolve) => {
        const end = (ok: boolean) => {
          clearTimeout(timer);
          process.off("message", answer);
          resolve(ok);
        };
        const answer = (msg: unknown) => {
          const parsed = z.object({ type: z.literal("setup-confirmed"), id: z.literal(id), ok: z.boolean() }).safeParse(msg);
          if (parsed.success) end(parsed.data.ok);
        };
        const timer = setTimeout(() => end(false), 90000);
        process.on("message", answer);
        send({ type: "setup-confirm", title, detail });
      });
    task = handle(payload, confirm).then(
      (value) => send({ type: "setup-result", value }),
      () =>
        send({
          type: "setup-result",
          error: "Could not finish this step. Check the signed client, folder and sign-in. Review the setup again before retrying.",
        }),
    );
  }
  process.on("message", listen);
  return async () => {
    stopping = true;
    process.off("message", listen);
    running?.abort();
    await task;
  };
}
