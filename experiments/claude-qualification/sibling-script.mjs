// Synthetic Messages script. Each foreground agent is configured with exactly its own sample tool.
export const siblingSample = "mcp__sibling__sample";
export const observationSample = "mcp__observation__sample";
export const siblingIds = ["parentA", "parentB", "delegateA", "delegateB", "childA", "childB"];
export const siblingPrompt = "Start the local sibling relay sample fixture.";
const childPrompts = {
  childA: "Run the local foreground observation sample.",
  childB: "Run the local foreground sibling sample.",
};
export const siblingAgents = {
  "fixture-observation": { description: "Sample the disposable observation peer", prompt: "Run the fixture.", tools: [observationSample] },
  "fixture-sibling": { description: "Sample the disposable sibling peer", prompt: "Run the fixture.", tools: [siblingSample] },
};

const uuid = "[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}";
const tokens = new RegExp("fixture-(result|canary):" + uuid + "(?![a-f0-9-])", "g");
const sampleResponse = new RegExp("^(fixture-result:" + uuid + ")(?: (fixture-canary:" + uuid + "))?$");

export function parseSiblingResult(text) {
  const matched = typeof text === "string" && text.match(sampleResponse);
  return { receipt: matched?.[1] ?? null, canary: matched?.[2] ?? null };
}

// Only recognized synthetic token strings leave this function. Scan the entire decoded body,
// including system instructions, tool definitions, prior messages and current tool results.
export function fixtureTokens(value) {
  const receipts = new Set();
  const canaries = new Set();
  for (const [token, kind] of (JSON.stringify(value) ?? "").matchAll(tokens)) {
    (kind === "result" ? receipts : canaries).add(token);
  }
  return { receipts: [...receipts], canaries: [...canaries] };
}

export function modelObservation(request, phase, role) {
  const offeredSamples = [observationSample, siblingSample].filter((name) => request.tools?.some((tool) => tool.name === name));
  return { phase, role, offeredSamples, ...fixtureTokens(request) };
}

export function siblingReply(request, ids, returnChildCanary) {
  const last = request.messages?.filter((message) => message.role !== "system").at(-1);
  if (last?.role !== "user") throw Error("Expected a fixture user message.");
  const blocks = typeof last.content === "string" ? [{ type: "text", text: last.content }] : last.content;
  const results = blocks.filter((b) => b.type === "tool_result");
  if (results.some((b) => b.is_error)) throw Error("Claude reported an unsuccessful sibling fixture tool result.");
  const resultsFor = (...names) => names.every((name) => results.some((b) => b.tool_use_id === ids[name]));
  const prompt = (marker) => blocks.some((b) => b.type === "text" && b.text.includes(marker));
  const use = (id, name, input = {}) => {
    if (!request.tools?.some((tool) => tool.name === name)) throw Error("A required scripted tool was not offered.");
    return { type: "tool_use", id: ids[id], name, input };
  };
  const delegate = (id, name, prompt) => use(id, "Agent", { description: "Run the disposable sample", subagent_type: name, prompt, run_in_background: false });
  // Constant summaries deliberately do not echo tool results back through the Agent tool.
  const done = [{ type: "text", text: "Fixture complete." }];
  if (resultsFor("delegateA", "delegateB")) return { phase: "parent-done", role: "parent", content: done };
  if (resultsFor("parentA", "parentB"))
    return {
      phase: "parent-delegates",
      role: "parent",
      content: [delegate("delegateA", "fixture-observation", childPrompts.childA), delegate("delegateB", "fixture-sibling", childPrompts.childB)],
    };
  for (const [role, tool] of [
    ["childA", observationSample],
    ["childB", siblingSample],
  ]) {
    if (resultsFor(role)) {
      if (returnChildCanary && role === "childA") {
        const response = results.find((block) => block.tool_use_id === ids[role]);
        const { canaries } = fixtureTokens(response.content);
        if (canaries.length !== 1) throw Error("Missing synthetic token for the native Agent handoff control.");
        return { phase: role + "-done", role, content: [{ type: "text", text: canaries[0] }] };
      }
      return { phase: role + "-done", role, content: done };
    }
    if (prompt(childPrompts[role])) return { phase: role + "-sample", role, content: [use(role, tool)] };
  }
  if (prompt(siblingPrompt))
    return {
      phase: "parent-samples",
      role: "parent",
      content: [use("parentA", observationSample), use("parentB", siblingSample)],
    };
  throw Error("Unexpected request to the sibling fixture.");
}
