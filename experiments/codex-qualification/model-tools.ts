// The generated Responses endpoint receives sorted tool names. Check every observed
// request, including retries. Keep changed names and model traffic out of the report.
export function checkModelTools(observed: readonly (readonly string[])[], mode: "read" | "observe" | "push") {
  const expected =
    mode === "push"
      ? ["case_list", "case_read", "memory_read_reference", "request_user_input"]
      : ["memory_get_source", ...(mode === "observe" ? ["memory_propose"] : []), "memory_search", "request_user_input"];
  const refusal = "[codex-task] protocol refusal: responses model-tools";
  for (const tools of observed) {
    if (tools.length !== expected.length || expected.some((name, index) => tools[index] !== name))
      throw new Error(refusal);
  }
}
