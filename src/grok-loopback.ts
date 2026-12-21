// Both the offline profile and the qualification harness use a fresh local
// endpoint. Neither accepts a model destination, settings or account secrets.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { prepareGrokJob, spawnGrokClient } from "./grok-process.ts";

export const LOCAL_MODEL = "connector-local";
export function prepareLoopbackJob(root: string, env?: NodeJS.ProcessEnv) {
  return prepareGrokJob(root, fileURLToPath(new URL("./grok-loopback.cs", import.meta.url)), env);
}

export function spawnLoopbackClient(helper: string, executable: string, root: string, workspace: string, port: number, token: string, modelTurns: number) {
  const home = join(root, ".grok");
  const model = LOCAL_MODEL;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error("Local endpoint unavailable.");
  const url = "http://127.0.0.1:" + port + "/v1";
  writeFileSync(
    join(home, "config.toml"),
    '[models]\ndefault="' +
      model +
      '"\nmax_retries=0\n[model.' +
      model +
      ']\nmodel="' +
      model +
      '"\nbase_url="' +
      url +
      '"\napi_backend="chat_completions"\nenv_key="FIXTURE_KEY"\n',
  );
  const env = {
    SystemRoot: process.env.SystemRoot,
    PATH: process.env.SystemRoot + "\\System32",
    HOME: root,
    USERPROFILE: root,
    GROK_HOME: home,
    APPDATA: root,
    LOCALAPPDATA: root,
    TEMP: root,
    TMP: root,
    XDG_CONFIG_HOME: root,
    XDG_DATA_HOME: root,
    FIXTURE_KEY: token,
    XAI_API_KEY: token,
    GROK_MODELS_BASE_URL: url,
    GROK_XAI_API_BASE_URL: url,
    GROK_DISABLE_AUTOUPDATER: "1",
  };

  return spawnGrokClient(helper, executable, grokStdioArguments(model, modelTurns, root), { cwd: workspace, env });
}

/** Same CLI contract for private ACP pipes with a fresh leader per launch. */
export function grokStdioArguments(model: string, modelTurns: number, root: string) {
  return [
    "--no-auto-update",
    "--model",
    model,
    "--max-turns",
    String(modelTurns),
    "--permission-mode",
    "default",
    "--no-subagents",
    "--no-memory",
    "--disable-web-search",
    "agent",
    "stdio",
    "--leader-socket",
    join(root, "leader.sock"),
  ];
}
