// Scripted Responses endpoint for the generated exercise only. It knows neither the arm nor
// any answer key. The read key and citation must travel through the actual client histories.
import { isDeepStrictEqual } from "node:util";
import { CODEX_LOOPBACK_MODEL } from "../../src/knowledge/codex-task-launcher.ts";
import { PUSHED_CONTEXT_FRAME } from "../../src/tool-text.ts";
import type { CodexAction, CodexReceiverInput } from "./codex-wire.ts";
import { trialDigest } from "./trial.ts";

export const receiverRuntime = Object.freeze({
  version: "0.177.4",
  executableDigest: "1b282960b16ec4295ca060ea1dd3f7db6825f6d4c5f030c8e63fb78ab717c418",
  model: CODEX_LOOPBACK_MODEL,
  reasoning: "low",
  // trialDigest of the whole observed Responses tools array, including the reviewed
  // message_user namespace, every description, both dynamic schemas and their order.
  toolsDigest: "441257ff82ddbdf0ad7d5444b91e17b6d8cf272f7c32e41e867c184ad0331c9d",
});

const keyFields = ["source", "revision", "digest"];
export const dynamicTools = [
  {
    name: "p0_catalogue",
    description: "List visible source, revision and digest keys and evidence annotations.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "p0_read",
    description: "Read the complete revision matching one visible source, revision and digest.",
    inputSchema: {
      type: "object",
      properties: Object.fromEntries(keyFields.map((key) => [key, { type: "string" }])),
      required: keyFields,
      additionalProperties: false,
    },
  },
];

type Key = Parameters<CodexReceiverInput["read"]>[0];
type Call = { type: "function_call"; id: string; call_id: string; name: string; arguments: string };
type Exchange = { call: Call; output?: string };

export function requireProtocol(valid: unknown): asserts valid {
  if (!valid) throw Error("Generated receiver protocol mismatch.");
}

export function validateTurn(prompt: string, frame: string | null) {
  requireProtocol(typeof prompt === "string" && prompt.trim() && prompt.isWellFormed() && !prompt.includes(PUSHED_CONTEXT_FRAME));
  if (frame !== null) {
    const prefix = PUSHED_CONTEXT_FRAME + "\n\n";
    requireProtocol(typeof frame === "string" && frame.isWellFormed() && Buffer.byteLength(frame) <= 2048 && frame.startsWith(prefix));
    const packet = JSON.parse(frame.slice(prefix.length));
    requireProtocol(packet?.schema === "synthetic-p0/1" && Array.isArray(packet.entries));
  }
}

function keyFrom(value: Key): Key {
  const { source, revision, digest } = value;
  requireProtocol(typeof source === "string" && source.trim() && typeof revision === "string" && revision.trim());
  requireProtocol(typeof digest === "string" && /^[a-f0-9]{64}$/.test(digest));
  return { source, revision, digest };
}

// These startup digests are independent of the model's tool inventory. Pin the native
// developer and skills templates, with only the two variable directories normalized.
function checkStartup(prefix: { type: string; role: string; content: { type: string; text: string }[] }[], home: string) {
  const [a, b, environment] = prefix;
  requireProtocol([a, b].every((m) => m.role === "developer") && environment.role === "user");
  requireProtocol(a.content.length === 1 && b.content.length === 2 && environment.content.length === 1);
  for (const item of prefix) requireProtocol(item.type === "message" && item.content.every((c) => c.type === "input_text" && typeof c.text === "string"));
  const profile = process.env.USERPROFILE;
  requireProtocol(home && profile);
  const normalized = b.content[0].text.replaceAll(home.replaceAll("\\", "/"), "<home>").replaceAll(profile.replaceAll("\\", "/"), "<user>");
  requireProtocol(trialDigest(a.content[0].text) === "b6c55b8b775f7d9bc4dec4c69d7fe3df66c401b19a1d6b3dc10b30dabe21e5ff");
  requireProtocol(trialDigest(normalized) === "74fb210a971b3a1b8f8fcec4cb3907bbe7f64d9dc0801102f83dddec1d0db8ad");
  requireProtocol(trialDigest(b.content[1].text) === "473779a9d2545b377f8fd4084ae87d97ebc01a6137591261bcce8ee3626728a5");
  const template =
    /^<environment_context>\s*<current_date>\d{4}-\d{2}-\d{2}<\/current_date>\s*<timezone>[A-Za-z0-9_+./-]+<\/timezone>\s*<\/environment_context>$/;
  requireProtocol(template.test(environment.content[0].text));
}

export type GeneratedTurn = Pick<CodexReceiverInput, "prompt" | "frame" | "script" | "tokenLimit" | "toolLimit">;

export class GeneratedScript {
  private readonly exchanges: Exchange[] = [];
  private readonly turn: GeneratedTurn;
  private initial?: string;
  observed?: { frame: string | null; prompt: string; toolsDigest: string; requestAtMs: number };
  readonly usage: { total_tokens: number }[] = [];
  private answer?: string;

  constructor(turn: GeneratedTurn) {
    validateTurn(turn.prompt, turn.frame);
    requireProtocol(turn.script === undefined || ["last", "multiple", "early", "denial"].includes(turn.script));
    this.turn = { ...turn };
  }

  // Every continuation must reproduce the full turn and the *exact* tool exchanges in order.
  // No retries, alternate histories, extra user messages, streamed partials or truncated output.
  respond(body: string, atMs: number, home: string) {
    const { model, reasoning, tools, input } = JSON.parse(body);
    const toolsDigest = trialDigest(tools);
    requireProtocol(model === receiverRuntime.model && reasoning?.effort === receiverRuntime.reasoning && toolsDigest === receiverRuntime.toolsDigest);
    requireProtocol(!this.answer && Array.isArray(input) && input.length === 4 + 2 * this.exchanges.length);
    checkStartup(input.slice(0, 3), home);
    const turn = input[3];
    const parts = this.turn.frame === null ? [this.turn.prompt] : [this.turn.frame, this.turn.prompt];
    requireProtocol(
      turn.type === "message" &&
        turn.role === "user" &&
        isDeepStrictEqual(
          turn.content,
          parts.map((text) => ({ type: "input_text", text })),
        ),
    );
    const initial = trialDigest(input.slice(0, 4));
    this.initial ??= initial;
    requireProtocol(this.initial === initial);
    this.observed ??= {
      frame: turn.content.length === 2 ? turn.content[0].text : null,
      prompt: turn.content.at(-1).text,
      toolsDigest,
      requestAtMs: atMs,
    };
    const replies: { catalogue?: Key[]; found?: boolean; row?: Key }[] = [];
    for (const [i, { call, output }] of this.exchanges.entries()) {
      const result = input[5 + 2 * i];
      requireProtocol(isDeepStrictEqual(input[4 + 2 * i], call));
      requireProtocol(output !== undefined && result.type === "function_call_output" && result.call_id === call.call_id && result.output === output);
      replies.push(JSON.parse(result.output));
    }

    const step = this.exchanges.length + 1;
    const usage = {
      input_tokens: 10,
      output_tokens: 5,
      total_tokens: 15,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens_details: { reasoning_tokens: 0 },
    };
    // The generated endpoint knows the exact cost of its next response before it sends it.
    requireProtocol(step * usage.total_tokens <= (this.turn.tokenLimit ?? 45));
    const call = (name: string, args: Key | Record<string, never>): Call => {
      requireProtocol(step <= (this.turn.toolLimit ?? 2));
      const request: Call = { type: "function_call", id: "fc_" + step, call_id: "call_" + step, name, arguments: JSON.stringify(args) };
      this.exchanges.push({ call: request });
      return request;
    };
    const finish = (action: CodexAction) => {
      this.answer = JSON.stringify(action);
      return { type: "message", role: "assistant", id: "msg_" + step, content: [{ type: "output_text", text: this.answer }] };
    };
    const next = () => {
      const abstain = () => finish({ decision: "abstain", citations: [] });
      if (this.turn.script === "early") return abstain();
      if (!replies.length) return call("p0_catalogue", {});
      const keys = replies[0].catalogue;
      requireProtocol(Array.isArray(keys));
      if (!keys.length) return abstain();
      if (step === 2) {
        if (this.turn.script === "multiple") return call("p0_read", keyFrom(keys[0]));
        const key = keyFrom(keys[keys.length - 1]);
        if (this.turn.script === "denial") key.digest = (key.digest[0] === "0" ? "1" : "0") + key.digest.slice(1);
        return call("p0_read", key);
      }
      if (this.turn.script === "denial") {
        requireProtocol(isDeepStrictEqual(replies[1], { found: false }));
        return abstain();
      }
      const read = replies.at(-1);
      requireProtocol(read?.found === true && read.row);
      if (step === 3 && this.turn.script === "multiple") return call("p0_read", keyFrom(keys[keys.length - 1]));
      const citations = replies.slice(1).map((r) => {
        requireProtocol(r.found === true && r.row);
        const { source, revision } = keyFrom(r.row);
        return { source, revision };
      });
      return finish({ decision: "recheck", citations });
    };
    const item = next();
    const id = "resp_" + step;
    this.usage.push({ total_tokens: usage.total_tokens });
    return [
      { type: "response.created", response: { id } },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { id, usage } },
    ]
      .map((event) => "event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n")
      .join("");
  }

  // Match the real native request to the outstanding model call *before* invoking the lookup.
  reply(callId: string, name: string, args: unknown, lookup: () => string) {
    const exchange = this.exchanges.at(-1);
    requireProtocol(exchange && exchange.output === undefined && exchange.call.call_id === callId && exchange.call.name === name);
    requireProtocol(isDeepStrictEqual(args, JSON.parse(exchange.call.arguments)));
    exchange.output = lookup();
    return exchange.output;
  }

  complete(answer: unknown) {
    requireProtocol(this.observed && this.answer && this.answer === answer);
    return this.observed;
  }
}
