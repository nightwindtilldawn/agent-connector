// A scripted agent that speaks the standard Agent Client Protocol in memory. No client, sign-in or network.
import { PassThrough } from "node:stream";

type Frame = Record<string, any>;
export interface AgentScript {
  models?: string[];
  model?: string;
  mode?: string | null;
  /** The error the client answers session/new with. */
  refuse?: number;
  /** Keeps its own model whatever it is asked to use. */
  stubborn?: boolean;
  /** Answers a changed setting with the model alone. */
  hidesMode?: boolean;
}

export class AcpAgent {
  readonly input = new PassThrough();
  readonly output = new PassThrough();
  readonly session = "native-session-1";
  readonly received: Frame[] = [];
  readonly prompts: { text: string; id: number }[] = [];
  readonly answers = new Map<string, Frame>();
  cancels = 0;
  /** Ends a cancelled prompt, as the protocol asks. */
  honoursCancel = true;
  private model: string;
  private mode: string | null;
  private readonly script: AgentScript;
  private buffer = "";
  private requests = 0;
  private watchers: (() => void)[] = [];

  constructor(script: AgentScript = {}) {
    this.script = script;
    this.model = script.model ?? "gemini-test-high";
    this.mode = script.mode === undefined ? "default" : script.mode;
    this.input.on("data", (chunk) => {
      this.buffer += chunk;
      for (let end = this.buffer.indexOf("\n"); end >= 0; end = this.buffer.indexOf("\n")) {
        const line = this.buffer.slice(0, end);
        this.buffer = this.buffer.slice(end + 1);
        this.take(JSON.parse(line));
      }
      for (const wake of this.watchers.splice(0)) wake();
    });
  }

  private send(frame: Frame) {
    if (!this.output.destroyed) this.output.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
  }
  options(model = this.model, mode = this.mode) {
    return [
      {
        id: "model",
        name: "Model",
        type: "select",
        currentValue: model,
        options: [
          { group: "all", name: "All", options: (this.script.models ?? ["gemini-test-high", "gemini-test-low"]).map((value) => ({ value, name: value })) },
        ],
      },
      ...(mode === null
        ? []
        : [
            {
              id: "mode",
              name: "Mode",
              type: "select",
              currentValue: mode,
              options: ["default", "accept-edits", "plan"].map((value) => ({ value, name: value })),
            },
          ]),
    ];
  }
  private take(frame: Frame) {
    this.received.push(frame);
    const { id, method, params } = frame;
    if (method === undefined) return void this.answers.set(String(id), frame.result ?? frame.error);
    if (method === "initialize") return this.send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
    if (method === "session/new") {
      if (this.script.refuse) return this.send({ id, error: { code: this.script.refuse, message: "Authentication required" } });
      return this.send({ id, result: { sessionId: this.session, configOptions: this.options() } });
    }
    if (method === "session/set_config_option") {
      if (params.configId === "model" && !this.script.stubborn) this.model = params.value;
      if (params.configId === "mode") this.mode = params.value;
      return this.send({ id, result: { configOptions: this.options(undefined, this.script.hidesMode ? null : undefined) } });
    }
    if (method === "session/prompt") return void this.prompts.push({ text: params.prompt[0].text, id });
    if (method === "session/cancel") {
      this.cancels++;
      if (this.honoursCancel) this.end("cancelled");
    }
  }
  /** Resolves once `ready` holds. Checked again whenever Connector writes. */
  async until(ready: () => boolean, what = "the client's next message") {
    const deadline = Date.now() + 5000;
    while (!ready()) {
      if (Date.now() > deadline) throw Error("Timed out waiting for " + what);
      await Promise.race([new Promise<void>((resolve) => this.watchers.push(resolve)), new Promise((resolve) => setTimeout(resolve, 10))]);
    }
  }
  prompt = (count: number) => this.until(() => this.prompts.length >= count, "prompt " + count);
  update(update: Frame, sessionId = this.session) {
    this.send({ method: "session/update", params: { sessionId, update } });
  }
  say = (text: string) => this.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
  end(stopReason: string) {
    this.send({ id: this.prompts.at(-1)!.id, result: { stopReason } });
  }
  fail(code: number) {
    this.send({ id: this.prompts.at(-1)!.id, error: { code, message: "private provider detail" } });
  }
  /** Asks for permission and returns the option Connector chose, or "cancelled". */
  async ask(toolCall: Frame, options: Frame[] = AcpAgent.choices, sessionId = this.session) {
    const id = "ask-" + ++this.requests;
    this.send({ id, method: "session/request_permission", params: { sessionId, toolCall, options } });
    await this.until(() => this.answers.has(id), "an answer to " + id);
    const { outcome } = this.answers.get(id)!;
    return outcome.outcome === "selected" ? (outcome.optionId as string) : "cancelled";
  }
  static readonly choices = [
    { optionId: "always", name: "Always allow", kind: "allow_always" },
    { optionId: "once", name: "Allow", kind: "allow_once" },
    { optionId: "no", name: "Deny", kind: "reject_once" },
  ];
}
