import { randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { antigravityConfigDir, antigravityDesktopServer, antigravityHelper } from "./agents/native-locations.ts";
import { config } from "./config.ts";

const worker = antigravityHelper();
const folder = dirname(worker);
const id = basename(folder);
const settingsPath = join(antigravityConfigDir(), "config.json");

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
  copyFileSync(resolve(import.meta.dirname, "..", "antigravity-sidecar", "replies.mjs"), worker);
  writeJson(join(folder, "sidecar.json"), {
    display_name: "Agent Connector replies",
    command: process.execPath,
    args: [worker, resolve(config.dataDir, "antigravity-channel"), antigravityDesktopServer()],
    restart_policy: "on-failure",
  });
}
if (enable || settings.sidecars?.[id]) {
  settings.sidecars ??= {};
  settings.sidecars[id] = { ...settings.sidecars[id], enabled: enable };
  writeJson(settingsPath, settings);
}
console.log(`Antigravity replies ${enable ? "enabled" : "disabled"}. Restart Antigravity Desktop to apply.`);
