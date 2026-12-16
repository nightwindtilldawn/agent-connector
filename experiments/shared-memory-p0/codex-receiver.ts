// Generated P0 adapter only. Each invocation owns one disposable app-server, thread, empty
// workspace, profile and loopback server. No login, provider choice, endpoint or CLI arguments.
import { spawn, type ChildProcessByStdio } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { addAbortListener, once } from "node:events";
import { mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { isDeepStrictEqual } from "node:util";
import { CODEX_DISABLED_BUILTINS, CodexTaskThread, qualifiedCodexExecutable, releaseCodexTask } from "../../src/knowledge/codex-task-launcher.ts";
import { studyDeadlineMs } from "../codex-qualification/study-tools.ts";
import { ProbeFailure } from "../codex-qualification/thread-attribution.ts";
import { dynamicTools, GeneratedScript, receiverRuntime, requireProtocol } from "./codex-loopback.ts";
import type { CodexCapture, CodexReceiverInput } from "./codex-wire.ts";
import { trialDigest } from "./trial.ts";

export { receiverRuntime };

type Phase = "setup" | "protocol" | "teardown" | "cancelled" | "timeout";
type Event = CodexCapture["events"][number];
type Lookup = Pick<CodexReceiverInput, "catalogue" | "read" | "signal" | "toolLimit">;

export class CodexReceiverFailure extends Error {
  readonly phase: Phase;
  // Private controller custody only. No receiver text, host paths or raw events in diagnostics.
  readonly #partial: Partial<CodexCapture>;
  constructor(phase: Phase, partial: Partial<CodexCapture>) {
    super("Generated Codex receiver failed during " + phase + ".");
    this.phase = phase;
    this.#partial = structuredClone(partial);
  }

  get partial() {
    return structuredClone(this.#partial);
  }
}

// Generic native tool dispatch. The model can look up any visible key in any order,
// including an older revision without a packet reference. The host owns the projection.
export function lookupDispatcher(host: Lookup) {
  let count = 0;
  return (name: string, args: Record<string, unknown>): string => {
    requireProtocol(!host.signal.aborted && ++count <= (host.toolLimit ?? 2));
    let text: string;
    if (name === "study_catalogue") {
      requireProtocol(isDeepStrictEqual(args, {}));
      text = JSON.stringify(host.catalogue());
    } else {
      const { source, revision, digest } = args;
      requireProtocol(name === "study_lookup" && isDeepStrictEqual(args, { source, revision, digest }));
      requireProtocol(typeof source === "string" && source.trim() && typeof revision === "string" && revision.trim());
      requireProtocol(typeof digest === "string" && /^[a-f0-9]{64}$/.test(digest));
      const result = host.read({ source, revision, digest });
      if (result.found === true) {
        const row = result.row;
        requireProtocol(row.visible === true && row.source === source && row.revision === revision && row.digest === digest);
        requireProtocol(typeof row.body === "string" && row.body.isWellFormed() && createHash("sha256").update(row.body).digest("hex") === digest);
      } else requireProtocol(isDeepStrictEqual(result, { found: false }));
      text = JSON.stringify(result);
    }
    requireProtocol(!host.signal.aborted && Buffer.byteLength(text) <= 4_000_000);
    return text;
  };
}

type Session = {
  input: CodexReceiverInput;
  workspace: string;
  home: string;
  failure: ProbeFailure;
  check: () => void;
  partial: Partial<CodexCapture>;
  events: Event[];
  reply: GeneratedScript["reply"];
};

async function nativeTurn(child: ChildProcessByStdio<Writable, Readable, null>, session: Session) {
  const { input, home, workspace, failure, events, check, partial } = session;
  const thread = new CodexTaskThread({
    home,
    workspace,
    provider: "probe",
    version: receiverRuntime.version,
    model: receiverRuntime.model,
    tools: dynamicTools.map((t) => t.name),
  });
  const lookup = lookupDispatcher(input);
  const pending = new Map<number, (result: unknown) => void>();
  const ids = new Set<number>();
  const done = Promise.withResolvers<void>();
  let id = 0;
  const write = (message: unknown) => {
    check();
    requireProtocol(child.stdin.writable);
    child.stdin.write(JSON.stringify(message) + "\n");
  };
  // Commit each phase inside the line callback before the next line in the same batch.
  const request = <T>(method: string, params: unknown, accept: (result: unknown) => T) => {
    const reply = Promise.withResolvers<T>();
    pending.set(++id, (result) => reply.resolve(accept(result)));
    write({ id, method, params });
    return failure.wait(reply.promise);
  };
  const lines = createInterface({ input: child.stdout, crlfDelay: Number.POSITIVE_INFINITY });
  lines.on("line", (line) => {
    try {
      check();
      const atMs = input.now();
      requireProtocol(line.length <= 4_000_000);
      const m = JSON.parse(line);
      if ("id" in m && !("method" in m)) {
        const accept = pending.get(m.id);
        requireProtocol(accept && "result" in m && !("error" in m));
        pending.delete(m.id);
        return accept(m.result);
      }
      const { method, params } = m;
      if ("id" in m) {
        requireProtocol(method === "item/tool/call" && Number.isSafeInteger(m.id) && !ids.has(m.id));
        ids.add(m.id);
        const name = thread.toolCall(params);
        events.push({ atMs, method, params });
        const text = session.reply(params.callId, name, params.arguments, () => lookup(name, params.arguments));
        write({ id: m.id, result: { contentItems: [{ type: "inputText", text }], success: true } });
        return;
      }
      const usage = method === "thread/tokenUsage/updated";
      if (thread.completed) requireProtocol(!usage && !["error", "item/started", "item/completed", "turn/started", "turn/completed"].includes(method));
      const completed = thread.notification(method, params);
      if (usage || method === "item/completed" || completed) events.push({ atMs, method, params });
      if (usage) {
        const tokens = params.tokenUsage.total.totalTokens;
        requireProtocol(params.threadId === thread.threadId && params.turnId === thread.turnId && thread.turnId);
        requireProtocol(Number.isSafeInteger(tokens) && tokens >= 0 && tokens <= (input.tokenLimit ?? 45));
      }
      if (completed) {
        partial.terminalAtMs = atMs;
        done.resolve();
      }
    } catch {
      failure.fail();
    }
  });
  await request("initialize", { clientInfo: { name: "agent-connector-p0", version: "0.0.1" }, capabilities: { experimentalApi: true } }, (r) =>
    thread.initialized(r),
  );
  write({ method: "initialized" });
  const threadId = await request(
    "thread/start",
    {
      cwd: workspace,
      ephemeral: true,
      sandbox: "read-only",
      approvalPolicy: "never",
      environments: [],
      model: receiverRuntime.model,
      dynamicTools,
    },
    (r) => {
      const id = thread.threadStarted(r);
      requireProtocol((r as { reasoningEffort: unknown }).reasoningEffort === receiverRuntime.reasoning);
      return id;
    },
  );
  const snapshot = await readdir(workspace);
  requireProtocol(!snapshot.length);
  const workspaceSnapshotDigest = trialDigest(snapshot);
  const workspaceDigest = trialDigest(workspace);
  const turnInput = (input.frame === null ? [input.prompt] : [input.frame, input.prompt]).map((text) => ({ type: "text", text, text_elements: [] }));
  const turnId = await request("turn/start", { threadId, input: turnInput }, (r) => {
    const id = thread.turnStarted(r);
    Object.assign(partial, { workspaceDigest, workspaceSnapshotDigest, threadId, turnId: id, boundAtMs: input.now() });
    return id;
  });
  await failure.wait(done.promise);
  check();
  requireProtocol(!pending.size && thread.completed && (await readdir(workspace)).length === 0);
  return { threadId, turnId, workspaceSnapshotDigest, workspaceDigest, answer: thread.answer };
}

const prefix = "ac-p0-receiver-";
async function registered() {
  const { exe, build } = await qualifiedCodexExecutable();
  requireProtocol(build.version === receiverRuntime.version && build.sha256 === receiverRuntime.executableDigest);
  requireProtocol(build.toolSurface === "message_user" && build.profiles.includes("read"));
  return exe;
}

export async function runCodexReceiver(submitted: CodexReceiverInput): Promise<CodexCapture> {
  const input = { ...submitted };
  const { signal, now, prompt, frame, script, tokenLimit = 45, toolLimit = 2 } = input;
  const events: Event[] = [];
  const partial: Partial<CodexCapture> = { events, usage: [] };
  const failure = new ProbeFailure();
  const markStop = () => {
    failure.fail();
    partial.terminalAtMs ??= now();
  };
  let phase: Phase = "setup";
  const cause = (): Phase => {
    if (phase === "teardown") return phase;
    if (signal?.aborted) return "cancelled";
    return performance.now() >= deadline ? "timeout" : phase;
  };
  const deadline = performance.now() + studyDeadlineMs;
  const check = () => {
    failure.check();
    requireProtocol(!signal.aborted && performance.now() < deadline);
  };
  try {
    const fields = ["prompt", "frame", "catalogue", "read", "script", "tokenLimit", "toolLimit", "signal", "now"];
    requireProtocol(Object.keys(input).every((k) => fields.includes(k)));
    requireProtocol(signal instanceof AbortSignal && typeof now === "function" && typeof input.catalogue === "function" && typeof input.read === "function");
    requireProtocol(Number.isSafeInteger(tokenLimit) && tokenLimit > 0 && Number.isSafeInteger(toolLimit) && toolLimit >= 0);
    const model = new GeneratedScript({ prompt, frame, script, tokenLimit, toolLimit });
    partial.usage = model.usage;
    check();
    const exe = await registered();
    const root = await realpath(tmpdir());
    const dir = await mkdtemp(join(root, prefix));
    const workspace = join(dir, "workspace");
    const home = join(dir, "home");
    const key = randomUUID();
    let busy = false;
    let launched = false;
    const server = createServer(async (req, res) => {
      try {
        check();
        requireProtocol(!busy && req.method === "POST" && req.url === "/v1/responses" && req.headers.authorization === "Bearer " + key);
        busy = true;
        let body = "";
        req.setEncoding("utf8");
        for await (const chunk of req) {
          body += chunk;
          requireProtocol(body.length <= 4_000_000);
        }
        check();
        requireProtocol(partial.turnId && partial.terminalAtMs === undefined);
        const sse = model.respond(body, now(), home);
        check();
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(sse);
        busy = false;
      } catch {
        failure.fail();
        res.destroy();
      }
    });
    const listener = addAbortListener(signal, markStop);
    const timer = setTimeout(markStop, Math.max(1, deadline - performance.now()));
    try {
      for (const path of [workspace, home, join(dir, "local"), join(dir, "roaming"), join(dir, "temp")]) await mkdir(path);
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      server.on("error", failure.fail);
      const address = server.address();
      requireProtocol(address && typeof address === "object" && address.address === "127.0.0.1");
      const config = [
        'model_provider="probe"',
        'model_providers.probe.name="probe"',
        'model_providers.probe.base_url="http://127.0.0.1:' + address.port + '/v1"',
        'model_providers.probe.wire_api="responses"',
        'model_providers.probe.env_key="PROBE_KEY"',
        'model="' + receiverRuntime.model + '"',
        'model_reasoning_effort="' + receiverRuntime.reasoning + '"',
        ...CODEX_DISABLED_BUILTINS,
      ];
      const system = process.env.SystemRoot ?? "C:\\Windows";
      check();
      const child = spawn(exe, ["app-server", ...config.flatMap((c) => ["-c", c])], {
        cwd: workspace,
        windowsHide: true,
        stdio: ["pipe", "pipe", "ignore"],
        env: {
          SystemRoot: system,
          PATH: join(system, "System32"),
          CODEX_HOME: home,
          USERPROFILE: dir,
          HOME: dir,
          PROBE_KEY: key,
          LOCALAPPDATA: join(dir, "local"),
          APPDATA: join(dir, "roaming"),
          TEMP: join(dir, "temp"),
          TMP: join(dir, "temp"),
        },
      });
      launched = true;
      const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
      child.once("error", failure.fail);
      child.once("close", failure.fail);
      child.stdin.on("error", failure.fail);
      child.stdout.on("error", failure.fail);
      phase = "protocol";
      try {
        const session = { input, home, workspace, failure, check, partial, events, reply: model.reply.bind(model) };
        const { answer, ...route } = await nativeTurn(child, session);
        const observed = model.complete(answer);
        const { boundAtMs, terminalAtMs } = partial;
        requireProtocol(boundAtMs !== undefined && terminalAtMs !== undefined && !busy);
        return { ...route, ...observed, boundAtMs, terminalAtMs, events, usage: model.usage };
      } finally {
        child.off("close", failure.fail);
        try {
          const exited = child.exitCode !== null || child.signalCode !== null;
          await releaseCodexTask({ pid: child.pid, exited, closed, dir, root, prefix });
        } catch {
          phase = "teardown";
          throw Error("Receiver teardown unconfirmed.");
        }
      }
    } finally {
      listener[Symbol.dispose]();
      clearTimeout(timer);
      Object.assign(partial, model.observed);
      if (server.listening) {
        const closed = once(server, "close");
        server.close();
        server.closeAllConnections();
        await closed;
      }
      if (!launched) {
        requireProtocol((await realpath(dir)) === dir && dirname(dir) === root && basename(dir).startsWith(prefix));
        await rm(dir, { recursive: true, force: true });
      }
      // A late invalid event, abort, or unfinished response invalidates an apparent success.
      check();
      requireProtocol(!busy);
      if (partial.terminalAtMs !== undefined && launched && phase === "protocol") {
        requireProtocol((await registered()) === exe);
        check();
      }
    }
  } catch {
    if (typeof now === "function") partial.terminalAtMs ??= now();
    throw new CodexReceiverFailure(cause(), partial);
  }
}
