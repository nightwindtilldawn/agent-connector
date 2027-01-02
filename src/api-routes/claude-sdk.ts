// Owner-initiated offline qualification. The SDK only gets a one-use
// loopback credential. The provider credential never enters its environment.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createSdkMcpServer, query, tool, InMemorySessionStore, type SessionStoreEntry } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { claudeSdkClient } from "../agents/client-adapters.ts";
import { isolatedClaudeEnvironment, restrictedReadSettings } from "../agents/claude-controls.ts";
import { checkClient } from "../client-check.ts";
import type { CompatibilityReport } from "../client-compatibility.ts";
import { withWindowsImage } from "../windows-check.ts";
import { directoryPin, installationFileIdentity, temporaryDirectory } from "../windows-installation.ts";
import {
  model as claudeModel,
  previewTool,
  readTool,
  editTool,
  type Conversation,
  type FileCall,
  fileCall,
  validateConversation,
  handleFile,
} from "./claude-messages.ts";
import { gatewayCurrent, gatewayQuestion, gatewayConversation } from "./metered-http.ts";
import { samples } from "./workbench.ts";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const selections = new WeakMap<CompatibilityReport, () => boolean>();

// Passive evidence only. Opening the offline session and every gateway
// request require separate authorization, independent of this result.
async function prepareClaude(signal: AbortSignal) {
  const report = Object.freeze(await checkClient(claudeSdkClient, signal));
  const parent = directoryPin(dirname(report.executable));
  const file = installationFileIdentity(report.executable);
  if (!file || !report.imageX64 || !report.stageIntegrity) throw Error("Unverified Claude SDK.");
  selections.set(report, () => {
    try {
      return parent.current() && installationFileIdentity(report.executable) === file;
    } catch {
      return false;
    }
  });
  return report;
}

interface ClaudeInput {
  client: CompatibilityReport;
  url: string;
  key: string;
  profile: string;
  prompt: string;
  resume?: string;
  signal: AbortSignal;
  onInit?(): void;
  onText(s: string): void;
  conversation?: Conversation;
  file?(call: FileCall): Promise<string>;
  approve(description: string, call?: FileCall): Promise<boolean>;
}

const sessions = new Map<string, { id: string; current: () => boolean; client: string; entries: SessionStoreEntry[] }>();
function isolatedProfile(profile: string, client: CompatibilityReport, resume?: string) {
  if (dirname(profile) !== realpathSync.native(tmpdir()) || realpathSync.native(profile) !== profile) throw Error("Expected a disposable profile.");
  const directories = ["profile", "temp", "claude", "workspace"].map((name) => join(profile, name));
  if (resume !== undefined) {
    const state = sessions.get(profile);
    if (!state || state.id !== resume || state.client !== client.identity || !state.current()) throw Error("Invalid Claude session.");
    sessions.delete(profile);
    return state;
  }
  if (readdirSync(profile).length) throw Error("Expected an empty profile.");
  for (const path of directories) mkdirSync(path);
  const pins = [profile, ...directories].map(directoryPin);
  return { current: () => pins.every((pin) => pin.current()), entries: [] as SessionStoreEntry[] };
}

// One window holds one isolated profile and one transcript. New session,
// close or failed recovery discards it. Never revisit a folder by session ID.
export async function openClaudeClient(signal: AbortSignal) {
  const client = await prepareClaude(signal);
  const lifetime = new AbortController();
  let root: Awaited<ReturnType<typeof temporaryDirectory>> | undefined;
  let active: Promise<{ sessionId: string }> | undefined;
  const current = () => !lifetime.signal.aborted && selections.get(client)?.() === true;
  async function dispose() {
    if (!root) return;
    sessions.delete(root.path);
    if (!root.current()) throw Error("Claude profile changed.");
    await rm(root.path, { recursive: true, maxRetries: 3 });
    root = undefined;
  }
  async function turn(input: Omit<ClaudeInput, "client" | "profile">) {
    const signal = AbortSignal.any([input.signal, lifetime.signal]);
    signal.throwIfAborted();
    if (!input.resume) {
      await dispose();
      root = await temporaryDirectory("ac-claude-sdk-", signal);
    }
    if (!root?.current() || !current()) throw Error("Claude session unavailable.");
    return runClaude({ ...input, signal, client, profile: root.path });
  }
  return {
    identity: client.identity,
    fileVersion: client.fileVersion,
    current,
    async run(input: Omit<ClaudeInput, "client" | "profile">) {
      if (active || !current()) throw Error("Claude SDK is busy or unavailable.");
      active = turn(input);
      try {
        return await active;
      } finally {
        active = undefined;
      }
    },
    async close() {
      selections.delete(client);
      lifetime.abort();
      await active?.catch(() => {});
      await dispose();
    },
  };
}

export async function runClaude(input: ClaudeInput): Promise<{ sessionId: string }> {
  const { url, key, signal, profile, resume, prompt } = input;
  signal.throwIfAborted();
  if (!gatewayCurrent(url, key) || (resume !== undefined && !uuid.test(resume))) throw Error("Invalid offline Claude route.");
  const conversation = input.conversation;
  if (conversation !== gatewayConversation(url, key)) throw Error("Unapproved conversation.");
  if (conversation) {
    validateConversation(conversation);
    if (resume !== undefined || conversation.prompt !== prompt || (conversation.tools && !input.file)) throw Error("Unapproved conversation.");
  } else if (!Object.values(samples).some((value) => value === prompt) && (resume !== undefined || !gatewayQuestion(url, key, prompt)))
    throw Error("Unapproved prompt.");
  const client = input.client;
  const selection = selections.get(client);
  if (!selection?.() || (await claudeSdkClient.locate(signal)) !== client.executable) throw Error("Claude SDK selection changed.");
  const { current: profileCurrent, entries } = isolatedProfile(profile, client, resume);
  // Windows can deny the child transcript writes. The SDK mirror callback
  // then never fires. Checkpoint only actual user, assistant and tool
  // messages in memory. The SDK materializes them for native resume. No
  // provider request, tool execution or previous approval is replayed.
  const store = new InMemorySessionStore();
  const session = resume ?? randomUUID();
  const prior = entries.slice();
  store.load = async (key) => (key.sessionId === session && !key.subpath ? prior : null);
  function record(type: string, message: unknown) {
    entries.push({
      type,
      message,
      uuid: randomUUID(),
      sessionId: session,
      parentUuid: entries.at(-1)?.uuid ?? null,
      isSidechain: false,
      timestamp: new Date().toISOString(),
    });
  }
  if (!conversation) record("user", { role: "user", content: prompt });
  const cwd = join(profile, "workspace");
  const env = {
    ...isolatedClaudeEnvironment(profile, process.env.SystemRoot!),
    ANTHROPIC_BASE_URL: url,
    ANTHROPIC_API_KEY: key,
    HTTP_PROXY: "http://127.0.0.1:1",
    HTTPS_PROXY: "http://127.0.0.1:1",
    NO_PROXY: "127.0.0.1",
  };
  const result = await withWindowsImage(
    client.executable,
    async (image) => {
      const current = () => !signal.aborted && image.current() && selection() && profileCurrent() && gatewayCurrent(url, key);
      if (!current() || image.sha256 !== client.sha256 || image.product !== claudeSdkClient.product || image.publisher !== claudeSdkClient.publisher)
        throw Error("Unverified Claude SDK.");
      const controller = new AbortController();
      const abort = () => controller.abort();
      signal.addEventListener("abort", abort, { once: true });
      let sessionId: string | undefined;
      let closed: Promise<void> | undefined;
      const fixture = createSdkMcpServer({
        name: "fixture",
        tools: [
          tool("preview", "Show a fictional document preview.", {}, async () => {
            if (!current() || (await input.approve("Preview the fictional document?")) !== true || !current())
              return { isError: true, content: [{ type: "text", text: "Preview denied." }] };
            return { content: [{ type: "text", text: "Preview ready." }] };
          }),
        ],
      });
      const allowed = conversation ? (conversation.tools ? [readTool, editTool] : []) : [previewTool];
      function invoke(name: string, args: unknown) {
        if (!conversation?.tools || !input.file) throw Error("No approved workspace.");
        return handleFile(conversation, fileCall(name, args), current, input.approve, input.file);
      }
      const workspace =
        conversation?.tools &&
        createSdkMcpServer({
          name: "workspace",
          tools: [
            tool("read", "Read the approved notes.txt file.", { path: z.string() }, async (args) => invoke(readTool, args)),
            tool("edit", "Replace exact text in the approved notes.txt file.", { path: z.string(), oldText: z.string(), newText: z.string() }, async (args) =>
              invoke(editTool, args),
            ),
          ],
        });
      const stream = query({
        // The gateway supplies the approved conversation. Never ask the
        // client to interpret arbitrary @file, slash commands or attachments.
        prompt: conversation ? "Respond to the approved conversation." : prompt,
        options: {
          pathToClaudeCodeExecutable: image.exe,
          cwd,
          env,
          spawnClaudeCodeProcess({ command, args, env: childEnv, signal: childSignal }) {
            if (closed || command !== image.exe || !current()) throw Error("Claude SDK changed before launch.");
            // SessionStore restores the synthetic transcript in a fresh SDK
            // directory. Never inherit a profile selected by the parent.
            const config = childEnv.CLAUDE_CONFIG_DIR;
            if (!config) throw Error("Missing isolated profile.");
            if (resume) {
              const root = dirname(dirname(config));
              if (
                dirname(root) !== realpathSync.native(tmpdir()) ||
                !/^claude-resume-[a-f0-9-]+$/i.test(basename(root)) ||
                config !== join(root, ".claude", basename(root).slice(0, "claude-resume-".length + 8)) ||
                realpathSync.native(config) !== config ||
                childEnv.CLAUDE_SECURESTORAGE_CONFIG_DIR !== join(profile, "claude")
              )
                throw Error("Unexpected resume directory.");
            } else if (config !== join(profile, "claude")) throw Error("Unexpected session directory.");
            // Preserve SDK handshake fields without inheriting credentials,
            // proxy settings, startup scripts or the desktop account's home.
            const child = spawn(command, args, {
              cwd,
              env: {
                ...env,
                CLAUDE_CONFIG_DIR: config,
                CLAUDE_SECURESTORAGE_CONFIG_DIR: join(profile, "claude"),
                CLAUDE_CODE_ENTRYPOINT: childEnv.CLAUDE_CODE_ENTRYPOINT,
                CLAUDE_AGENT_SDK_VERSION: childEnv.CLAUDE_AGENT_SDK_VERSION,
                CLAUDE_CODE_SDK_READS_SESSION_STATE: childEnv.CLAUDE_CODE_SDK_READS_SESSION_STATE,
                BUN_ENABLE_CRASH_REPORTING: "0",
              },
              windowsHide: true,
              signal: childSignal,
              stdio: ["pipe", "pipe", "ignore"],
            });
            closed = new Promise((resolve) => child.once("close", () => resolve()));
            return child;
          },
          model: claudeModel,
          abortController: controller,
          resume,
          sessionId: resume ? undefined : session,
          persistSession: !conversation,
          sessionStore: conversation ? undefined : store,
          includePartialMessages: true,
          settingSources: [],
          settingsDelivery: "initialize",
          settings: { ...restrictedReadSettings(), disableAllHooks: true },
          extraArgs: { bare: null, restricted: null, "disable-slash-commands": null, "system-prompt-snapshot": "off" },
          strictMcpConfig: true,
          tools: [],
          disallowedTools: ["ListMcpResourcesTool", "ReadMcpResourceTool", "ToolSearch"],
          mcpServers: conversation ? (workspace ? { workspace } : {}) : { fixture },
          permissionMode: "default",
          canUseTool: async (name, args) => {
            if (current() && allowed.includes(name)) {
              if (name === previewTool && Object.keys(args).length === 0) return { behavior: "allow", updatedInput: {} };
              if (workspace) {
                fileCall(name, args);
                return { behavior: "allow", updatedInput: args };
              }
            }
            return { behavior: "deny", message: "Unavailable in offline qualification." };
          },
          systemPrompt: conversation ? "Use only the approved notes.txt workspace." : "Answer the offline fixture using only its preview tool if requested.",
          maxTurns: 3,
          thinking: { type: "disabled" },
        },
      });
      try {
        for await (const message of stream) {
          if (!current()) throw Error("Claude session changed.");
          if (message.type === "system" && message.subtype === "init") {
            if (
              message.apiKeySource !== "ANTHROPIC_API_KEY" ||
              message.model !== claudeModel ||
              message.tools.length !== allowed.length ||
              !allowed.every((name) => message.tools.includes(name))
            )
              throw Error("Unexpected Claude capability.");
            input.onInit?.();
          }
          if (!conversation && (message.type === "assistant" || message.type === "user")) record(message.type, message.message);
          if (message.type === "stream_event" && message.event.type === "content_block_delta" && message.event.delta.type === "text_delta")
            input.onText(message.event.delta.text);
          if (message.type === "result" && message.subtype === "success" && !message.is_error) sessionId = message.session_id;
        }
        if (sessionId !== session || !current()) throw Error("Incomplete Claude response.");
        return { sessionId };
      } catch {
        signal.throwIfAborted();
        throw Error("Claude SDK query failed.");
      } finally {
        signal.removeEventListener("abort", abort);
        stream.close();
        await closed;
      }
    },
    signal,
  );
  signal.throwIfAborted();
  if (!conversation) sessions.set(profile, { id: result.sessionId, current: profileCurrent, client: client.identity, entries });
  return result;
}
