import { randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { config } from "./config.ts";

const id = "agent-connector-replies";
const root = process.env.ANTIGRAVITY_CONFIG_DIR ?? join(homedir(), ".gemini", "config");
const folder = join(root, "sidecars", id);
const settingsPath = join(root, "config.json");

function readSettings() {
  try {
    const value = JSON.parse(readFileSync(settingsPath, "utf8").replace(/^\uFEFF/, ""));
    if (
      !value ||
      typeof value !== "object" ||
      Array.isArray(value) ||
      (value.sidecars !== undefined && (!value.sidecars || typeof value.sidecars !== "object" || Array.isArray(value.sidecars)))
    ) {
      throw new Error("Unexpected Antigravity settings format.");
    }
    return value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
}

function writeJson(path: string, value: unknown) {
  const temp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify(value, null, 2) + "\n");
  renameSync(temp, path);
}

const enable = process.argv[2] === "install";
const settings = readSettings();
if (enable) {
  mkdirSync(folder, { recursive: true });
  const worker = join(folder, "replies.mjs");
  copyFileSync(resolve(import.meta.dirname, "..", "antigravity-sidecar", "replies.mjs"), worker);
  writeJson(join(folder, "sidecar.json"), {
    display_name: "Agent Connector replies",
    command: process.execPath,
    args: [
      worker,
      resolve(config.dataDir, "antigravity-channel"),
      join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "Programs", "Antigravity", "resources", "bin", "language_server.exe"),
    ],
    restart_policy: "on-failure",
  });
}
if (enable || settings.sidecars?.[id]) {
  settings.sidecars ??= {};
  settings.sidecars[id] = { ...settings.sidecars[id], enabled: enable };
  writeJson(settingsPath, settings);
}
console.log(`Antigravity replies ${enable ? "enabled" : "disabled"}. Restart Antigravity Desktop to apply.`);
