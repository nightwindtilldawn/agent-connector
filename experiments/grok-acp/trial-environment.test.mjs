import assert from "node:assert/strict";
import { test } from "node:test";
import { baseEnvironment, KEEP, loginEnvironment } from "./trial-environment.mjs";

const sentinels = {
  XAI_API_KEY: "sentinel",
  GROK_API_KEY: "sentinel",
  CURSOR_API_KEY: "sentinel",
  ANTHROPIC_API_KEY: "sentinel",
  OPENAI_API_KEY: "sentinel",
  HTTPS_PROXY: "http://sentinel",
  HTTP_PROXY: "http://sentinel",
  ALL_PROXY: "http://sentinel",
  NO_PROXY: "sentinel",
  SSL_CERT_FILE: "C:\\sentinel.pem",
  NODE_EXTRA_CA_CERTS: "C:\\sentinel.pem",
  NODE_OPTIONS: "--require sentinel",
  GROK_HOME: "C:\\sentinel\\.grok",
  GROK_BASE_URL: "http://sentinel",
  GROK_TURN_TRANSIENT_RETRY: "9",
  CLAUDE_CONFIG_DIR: "C:\\sentinel",
  CODEX_HOME: "C:\\sentinel",
  AGENT_CONNECTOR_DATA: "C:\\sentinel",
  AGENT_CONNECTOR_GROK_ACP_EXE: "C:\\sentinel.exe",
  AC_TRIAL_REHEARSAL: "1",
  PATH: "C:\\sentinel",
  Path: "C:\\sentinel",
  // Windows matches names without regard to case. The list is matched exactly.
  systemroot: "C:\\sentinel",
};
const real = { SystemRoot: "C:\\Windows", USERPROFILE: "C:\\Users\\example", LOCALAPPDATA: "C:\\Users\\example\\AppData\\Local", TEMP: "C:\\Users\\example\\AppData\\Local\\Temp" };

test("the base environment passes on only the listed names and a fixed PATH", () => {
  const base = baseEnvironment({ ...sentinels, ...real });
  assert.deepEqual(Object.keys(base).sort(), [...Object.keys(real), "PATH"].sort());
  assert.ok(Object.isFrozen(base));
  assert.equal(JSON.stringify(base).includes("sentinel"), false);
  assert.equal(base.PATH, "C:\\Windows\\System32;C:\\Windows;C:\\Windows\\System32\\WindowsPowerShell\\v1.0;C:\\Program Files\\nodejs");
  for (const name of Object.keys(base)) assert.ok(name === "PATH" || KEEP.includes(name), name);
  // An inherited property is not a variable of the calling window.
  assert.equal("SystemDrive" in baseEnvironment(Object.create({ SystemDrive: "C:" })), false);
});

test("the sign-in adds exactly the trial profile and the update switch", () => {
  const base = baseEnvironment({ ...sentinels, ...real });
  const login = loginEnvironment(base, "C:\\run\\native-home");
  assert.deepEqual(Object.keys(login).sort(), [...Object.keys(base), "GROK_HOME", "GROK_DISABLE_AUTOUPDATER"].sort());
  assert.equal(login.GROK_HOME, "C:\\run\\native-home\\.grok");
  assert.equal(login.GROK_DISABLE_AUTOUPDATER, "1");
  assert.equal(JSON.stringify(login).includes("sentinel"), false);
  for (const name of Object.keys(login)) assert.equal(/KEY|TOKEN|PROXY|NODE_|REHEARSAL|BASE_URL/i.test(name), false, name);
  // The frozen base is not changed by building a child's environment.
  assert.equal("GROK_HOME" in base, false);
});
