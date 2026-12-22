// Shared by the query regression and the offscreen Workbench. No provider or login is involved.
export function peerPlan() {
  const event = (uuid: string, type: string, content: unknown, extra: object = {}) =>
    JSON.stringify({ uuid, type, sessionId: "s", message: { role: type, content }, ...extra });
  const task = (id: string, subject: string) => ({ type: "tool_use", name: "TaskCreate", id, input: { subject } });
  const result = (id: string, number: number) => ({ type: "tool_result", tool_use_id: id, content: "Task #" + number + " created successfully" });
  return [
    event("owner", "user", "Earlier work"),
    event("old", "assistant", [task("late", "Earlier task")]),
    event("peer", "user", "Relay envelope", { isMeta: true, origin: { kind: "peer", body: "Check the sample" } }),
    event("calls", "assistant", [task("first", "Read sample"), task("failed", "Ignore this"), task("last", "Check totals")]),
    // Neither a late result from the previous run nor an envelope for the whole batch owns an item here.
    event("results", "user", [result("late", 1), result("last", 3), { ...result("failed", 2), is_error: true }, result("first", 4)], {
      toolUseResult: { task: { id: "9", subject: "Ambiguous result" } },
    }),
    ...Array.from({ length: 740 }, (_, i) => event("tail" + i, "assistant", "Later text " + i)),
  ];
}
