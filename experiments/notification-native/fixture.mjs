// Synthetic only. Use the same sessions, duplicate requests, long label and unknown agent in each renderer.
export function sample(count, now = Date.now()) {
  const agents = ["codex", "codex", "grok", "deepseek", "unknown"];
  const names = [
    "Review the project plan",
    "Release checklist",
    "Backfill the archive",
    "Windows desktop",
    "Confirm the internationalization and accessibility regression matrix",
  ];
  const sessions = Array.from({ length: count }, (_, index) => {
    const agent = agents[index % agents.length];
    const sessionId = "sample-" + index;
    return {
      key: agent + ":" + sessionId,
      agent,
      sessionId,
      title: names[index] ?? "Documentation " + index,
      cwd: "C:\\Demo\\Northwind",
      client: null,
      startedAt: now - 3600000,
      updatedAt: now - (count - index) * 60000,
      state: "waiting",
      reachable: false,
      model: null,
    };
  });
  const requests = sessions.map(({ agent, sessionId, updatedAt }, i) => ({
    id: "request-" + i,
    agent,
    sessionId,
    createdAt: updatedAt,
    toolName: "Read",
    kind: i === 0 ? "permission" : i % 2 ? "question" : "plan",
    summary: "Private fixture text",
    questions: [],
  }));
  if (count) requests.push({ ...requests[0], id: "second", kind: "question" });
  const quotas = ["codex", "grok"].map((agent, index) => ({
    agent,
    observedAt: now,
    source: "fixture",
    windows: [{ id: "five", short: "5h", name: "Five hours", usedPercent: index ? 81 : 34, resetAt: now + 7200000, windowSeconds: 18000 }],
  }));
  return { sessions, requests, quotas };
}
