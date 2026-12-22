// The models a native client itself offers for a new session. Only control
// requests to the installed client: no user turn, and nothing is saved.
import { config } from "../config.ts";
import type { NativeModel } from "../api-types.ts";
import type { JsonProcess } from "../quotas.ts";

const unavailable = "Could not read the model list.";
const PAGES = 5;
const text = (value: unknown) => (typeof value === "string" ? value : "");

/** Codex's picker list. Hidden models stay hidden, as in Codex. */
export async function codexModels(server: JsonProcess): Promise<NativeModel[]> {
  let id = 0;
  const deadline = Date.now() + 15000;
  const request = async (method: string, params: unknown) => {
    server.send({ method, id: ++id, params });
    const answer = await server.next((m) => m?.id === id, deadline);
    if (!answer?.result || answer.error) throw Error(unavailable);
    return answer.result;
  };
  try {
    await request("initialize", { clientInfo: { name: "agent_connector", title: "Agent Connector", version: "0.1.0" } });
    server.send({ method: "initialized" });
    const models: NativeModel[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < PAGES; page++) {
      const result = await request("model/list", cursor ? { cursor } : {});
      if (!Array.isArray(result.data)) throw Error(unavailable);
      for (const m of result.data) if (m?.hidden !== true) models.push({ id: text(m?.model), name: text(m?.displayName), description: text(m?.description) });
      cursor = text(result.nextCursor) || undefined;
      if (!cursor) break;
    }
    return models;
  } finally {
    server.close();
  }
}

export const claudeModelArguments = [
  "-p",
  "--input-format",
  "stream-json",
  "--output-format",
  "stream-json",
  "--verbose",
  "--no-session-persistence",
  "--strict-mcp-config",
  "--settings",
  // Given inline: a settings file could have been changed to let hooks run.
  JSON.stringify({ disableAllHooks: true }),
];
export const claudeModelOptions = (env: Record<string, string>) => ({
  env: { ...env, CLAUDE_CODE_ENTRYPOINT: "agent-connector" },
  unset: Object.keys(process.env).filter((k) => !Object.hasOwn(env, k) && k !== "CLAUDE_CODE_ENTRYPOINT"),
  // Never the project: listing must not load its settings before the owner opens it.
  cwd: config.dataDir,
});

/** What Claude Code's own /model picker offers. Its "default" entry is our "no choice". */
export async function claudeModels(engine: JsonProcess): Promise<NativeModel[]> {
  const id = "agent-connector-models";
  try {
    engine.send({ type: "control_request", request_id: id, request: { subtype: "initialize" } });
    const answer = await engine.next((m) => m?.type === "control_response" && m.response?.request_id === id, Date.now() + 15000);
    const models = answer?.response?.subtype === "success" ? answer.response.response?.models : undefined;
    if (!Array.isArray(models)) throw Error(unavailable);
    return models.filter((m) => m?.value !== "default").map((m) => ({ id: text(m?.value), name: text(m?.displayName), description: text(m?.description) }));
  } finally {
    engine.close();
  }
}
