import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { modelObservation, observationSample, siblingIds, siblingReply } from "./sibling-script.mjs";
import { workspaceIds, workspaceReply } from "./workspace-script.mjs";
import { proposalIds, taskIds, taskReply } from "./task-read-script.mjs";
import { isWorkerScenario, workerReply, workerUseIds } from "./worker-workspace.mjs";

export const sample = observationSample;
export const parentPrompt = "Run the local connector observation fixture.";
const childPrompt = "Return the local observation for fixture child one.";
const secondChildPrompt = "Return the local observation for fixture child two.";

export const pinnedReadTool = "mcp__observation__memory_get_source";
const finished = () => [{ type: "text", text: "Fixture complete." }];

// Fixed replies for one script. The caller provides no model, tools, completions or commands.
function replyTo(request, steps, expected, pinnedRevision) {
  const use = (id, name = pinnedRevision ? pinnedReadTool : sample, input = pinnedRevision ? { revision: pinnedRevision } : {}) =>
    ({ type: "tool_use", id, name, input });
  const last = request.messages?.filter((m) => m.role !== "system").at(-1);
  if (last?.role !== "user") throw new Error("Expected a fixture user message.");
  const blocks = typeof last.content === "string" ? [{ type: "text", text: last.content }] : last.content;
  const results = blocks.filter((b) => b.type === "tool_result");
  const ids = new Set(results.map((b) => b.tool_use_id));
  if (results.some((b) => b.is_error)) throw new Error("Claude reported an unsuccessful fixture tool result.");
  const initial = (marker) => blocks.some((b) => b.type === "text" && b.text.includes(marker));
  const next = (name, content) => {
    if (steps.includes(name)) throw new Error("Claude repeated a scripted model phase: " + name);
    steps.push(name);
    return content;
  };
  if (ids.has(expected.last)) return next("parent-done", finished());
  if (ids.has(expected.delegate) && ids.has(expected.delegate2) && ids.has(expected.mixed)) {
    if (!steps.includes("child-done") || !steps.includes("second-child-done")) throw new Error("Delegations returned before both children completed.");
    return next("parent-after-child", [use(expected.last)]);
  }
  if (ids.has(expected.child)) return next("child-done", finished());
  if (ids.has(expected.child2)) return next("second-child-done", finished());
  if (ids.has(expected.batchA) && ids.has(expected.batchB)) {
    if (!request.tools?.some((t) => t.name === "Agent")) throw new Error("The Claude session did not offer Agent.");
    const delegate = (id, prompt) =>
      use(id, "Agent", { description: "Observe the disposable fixture", prompt, subagent_type: "fixture-child", run_in_background: false });
    return next("parent-and-delegates", [use(expected.mixed), delegate(expected.delegate, childPrompt), delegate(expected.delegate2, secondChildPrompt)]);
  }
  if (ids.has(expected.first)) return next("parent-batch", [use(expected.batchA), use(expected.batchB)]);
  if (initial(childPrompt)) return next("child", [use(expected.child)]);
  if (initial(secondChildPrompt)) return next("second-child", [use(expected.child2)]);
  if (initial(parentPrompt)) return next("parent-first", [use(expected.first)]);
  throw new Error("Unexpected request to the scripted model.");
}

function sendMessage(response, request, content) {
  const stop = content.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn";
  const message = {
    type: "message",
    id: "msg_" + randomUUID(),
    role: "assistant",
    model: request.model,
    content,
    stop_reason: stop,
    stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 10 },
  };
  if (!request.stream) {
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(message));
    return;
  }
  response.writeHead(200, { "content-type": "text/event-stream" });
  const emit = (type, fields) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
  emit("message_start", { message: { ...message, content: [], stop_reason: null } });
  for (const [index, block] of content.entries()) {
    const tool = block.type === "tool_use";
    emit("content_block_start", { index, content_block: tool ? { ...block, input: {} } : { type: "text", text: "" } });
    emit("content_block_delta", {
      index,
      delta: tool ? { type: "input_json_delta", partial_json: JSON.stringify(block.input) } : { type: "text_delta", text: block.text },
    });
    emit("content_block_stop", { index });
  }
  emit("message_delta", { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 10 } });
  emit("message_stop", {});
  response.end();
}

/** Private loopback Messages fixture with a fresh token. No provider requests or network forwarding. */
export async function startScriptedModel(siblings = false, returnChildCanary = false, pinnedRevision, workspaceScenario, profileReply) {
  const token = randomUUID();
  const worktree = workspaceScenario === "workspace-worktree";
  const workspaceUnsupported = [];
  const worker = isWorkerScenario(workspaceScenario);
  const task = workspaceScenario === "task-collection" || workspaceScenario === "task-proposals";
  const taskSequence = workspaceScenario === "task-proposals" ? proposalIds : taskIds;
  const taskState = {};
  const roles = task ? taskSequence : worker ? workerUseIds(workspaceScenario) : workspaceScenario ? workspaceIds(worktree) : siblings ? siblingIds : ["first", "batchA", "batchB", "mixed", "delegate", "child", "delegate2", "child2", "last"];
  const expected = Object.fromEntries(
    roles.map((role) => [
      role,
      "toolu_fixture_" + randomUUID().replaceAll("-", ""),
    ]),
  );
  const steps = [];
  const modelVisibility = [];
  const requests = { messages: 0, countTokens: 0, unexpectedPath: 0, rejected: 0 };
  let failure;
  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || req.headers["x-api-key"] !== token) {
      requests.rejected++;
      return res.writeHead(403).end();
    }
    const path = req.url.split("?")[0];
    const countTokens = path === "/v1/messages/count_tokens";
    if (countTokens) {
      requests.countTokens++;
      if (!siblings) return res.writeHead(200, { "content-type": "application/json" }).end('{"input_tokens":10}');
    } else if (path !== "/v1/messages") {
      requests.unexpectedPath++;
      return res.writeHead(404).end();
    } else requests.messages++;
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 1024 * 1024) throw new Error("Fixture request exceeded the size limit.");
        chunks.push(chunk);
      }
      const request = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (countTokens) {
        // Token counting has no script phase or reliable native caller marker.
        modelVisibility.push(modelObservation(request, "count-tokens", "unknown"));
        return res.writeHead(200, { "content-type": "application/json" }).end('{"input_tokens":10}');
      }
      if (profileReply === "quota-exhausted") {
        return res.writeHead(429, {"content-type":"application/json","retry-after":"1"})
          .end('{"type":"error","error":{"type":"rate_limit_error","message":"Synthetic rate limit"}}');
      }
      if (profileReply) sendMessage(res, request, await profileReply(request));
      else if (siblings) {
        const { phase, role, content } = siblingReply(request, expected, returnChildCanary);
        if (steps.includes(phase)) throw Error("Claude repeated a sibling model phase: " + phase);
        steps.push(phase);
        modelVisibility.push(modelObservation(request, phase, role));
        sendMessage(res, request, content);
      } else if (task) sendMessage(res, request, taskReply(request, expected, steps, taskState, taskSequence));
      else if (worker) sendMessage(res, request, workerReply(request, expected, steps, pinnedRevision, workspaceScenario));
      else if (workspaceScenario) sendMessage(res, request, workspaceReply(request, expected, steps, pinnedRevision, pinnedReadTool, worktree, workspaceUnsupported, workspaceScenario === "workspace-nested"));
      else sendMessage(res, request, replyTo(request, steps, expected, pinnedRevision));
    } catch (error) {
      failure = error instanceof SyntaxError ? "Invalid fixture request." : error.message;
      res
        .writeHead(400, { "content-type": "application/json" })
        .end('{"type":"error","error":{"type":"invalid_request_error","message":"Unexpected fixture request"}}');
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    url: "http://127.0.0.1:" + server.address().port,
    token,
    steps,
    expected,
    requests,
    modelVisibility,
    workspaceUnsupported,
    failure: () => failure,
    close: () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  };
}
