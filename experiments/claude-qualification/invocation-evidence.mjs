import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

// Inspect only the coordinator's disposable profile. Take this snapshot at receipt of the HTTP call,
// before any asynchronous OS lookup; a later observation cannot establish availability at admission.
export function evidenceAtCall(root, configDir, sessionId, onTranscriptRow) {
  const transcripts = [];
  const hooks = [];
  let incomplete = false;
  function entries(path) {
    try {
      const stat = lstatSync(path);
      if (!stat.isDirectory()) {
        incomplete = true;
        return [];
      }
      return readdirSync(path, { withFileTypes: true });
    } catch (err) {
      if (err.code !== "ENOENT") incomplete = true;
      return [];
    }
  }
  function contents(file) {
    try {
      const stat = lstatSync(file);
      if (!stat.isFile() || stat.size > 4 * 1024 * 1024) {
        incomplete = true;
        return "";
      }
      return readFileSync(file, "utf8");
    } catch {
      incomplete = true;
      return "";
    }
  }
  function readTranscript(file, placement, agent = null) {
    for (const line of contents(file).split(/\r?\n/)) {
      if (!line) continue;
      try {
        const row = JSON.parse(line);
        onTranscriptRow?.(row, placement, agent);
        if (row.type !== "assistant" || !Array.isArray(row.message?.content)) continue;
        for (const part of row.message.content) {
          if (part.type === "tool_use" && part.name === "mcp__observation__sample" && typeof part.id === "string") {
            transcripts.push({ use: part.id, placement, agent, session: row.sessionId, sidechain: row.isSidechain === true });
          }
        }
      } catch {
        incomplete = true;
      }
    }
  }
  const projects = join(configDir, "projects");
  for (const project of entries(projects).filter((e) => e.isDirectory())) {
    const folder = join(projects, project.name);
    for (const e of entries(folder)) {
      if (e.isFile() && e.name === sessionId + ".jsonl") readTranscript(join(folder, e.name), "main");
      if (!e.isDirectory() || e.name !== sessionId) continue;
      const sub = join(folder, e.name, "subagents");
      for (const f of entries(sub).filter((f) => f.isFile() && /^agent-[\w-]+\.jsonl$/.test(f.name))) {
        readTranscript(join(sub, f.name), "subagent", f.name.slice("agent-".length, -".jsonl".length));
      }
    }
  }
  const receipts = join(root, "receipts");
  for (const e of entries(receipts).filter((e) => e.isFile() && e.name.endsWith(".json"))) {
    try {
      const row = JSON.parse(contents(join(receipts, e.name)));
      if (
        typeof row?.session !== "string" ||
        typeof row.use !== "string" ||
        !(row.agent === null || typeof row.agent === "string") ||
        !(row.type === null || typeof row.type === "string")
      ) {
        incomplete = true;
        continue;
      }
      hooks.push(row);
    } catch {
      incomplete = true;
    }
  }
  return { transcripts, hooks, incomplete };
}

// Diagnostic only. Neither call arguments nor the scripted scenario, response order, socket, or timing
// enters this comparison. A missing hook agent ID cannot by itself identify the top-level caller.
export function correlate(meta, snapshot, sessionId) {
  const unknown = (reason) => ({ placement: "unavailable", reason });
  const id = meta?.["claudecode/toolUseId"];
  if (typeof id !== "string" || !id) return unknown("no tool-use ID");
  if (snapshot.incomplete) return unknown("incomplete snapshot");
  const records = snapshot.transcripts.filter((row) => row.use === id);
  const hooks = snapshot.hooks.filter((row) => row.use === id);
  if (records.length > 1 || hooks.length > 1) return unknown("ambiguous ID");
  if ([...records, ...hooks].some((row) => row.session !== sessionId)) return unknown("session mismatch");
  const record = records[0];
  const hook = hooks[0];
  if (record?.placement === "main" && (record.sidechain || hook?.agent)) return unknown("conflicting placement");
  if (record?.placement === "subagent" && hook && record.agent !== hook.agent) return unknown("conflicting agent");
  if (record) return { placement: record.placement, source: "transcript", agent: record.agent ?? null };
  if (hook?.agent) return { placement: "subagent", source: "hook", agent: hook.agent };
  return unknown("no positive placement");
}
