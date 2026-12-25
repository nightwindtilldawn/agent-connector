// The homes of every real agent, for a rehearsal (test/team/harness.ts): empty folders of its own. The engine's server
// looks for running Claude Code and Grok sessions and for providers' caches on this computer, whatever agents it was
// given, and it finds each place through the environment. So a process that opens a rehearsal has all of them pointed
// into one temporary folder, which goes when the process ends. src/config.ts reads its places once, as it is loaded:
// this module is the first import of every file in this folder, and of the team's other test files that start a server.
// The rest of the tests that start one take test/empty-homes.ts instead, but for the older ones. A test holds each to it.
//
// A test that starts a process with homes it made, or that sets some before it loads such a file, says so: it names
// their folder in AC_TEST_HOMES. What points into that folder stays as the test set it. Everything else is still ours.
//
// Whatever is derived from the user's own folders follows USERPROFILE, LOCALAPPDATA and APPDATA. A place with a
// variable of its own is named here too. test/team/homes.test.ts fails on one that src/ reads and this list lacks.
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";

/** Each variable that says where something of the user's or a provider's is, and where in the rehearsal's own folder it points. */
export const HOMES: Readonly<Record<string, string>> = {
  USERPROFILE: "user",
  HOME: "user",
  LOCALAPPDATA: "user/AppData/Local",
  APPDATA: "user/AppData/Roaming",
  CLAUDE_CONFIG_DIR: "claude",
  CODEX_HOME: "codex",
  GROK_HOME: "grok",
  DSH_HOME: "dsh",
  GROK_BOT_DIR: "grok-bot",
  ANTIGRAVITY_HOME: "antigravity",
  ANTIGRAVITY_CONFIG_DIR: "antigravity-config",
};

/** Variables that name a provider's program, or a place one works in. A rehearsal has none. */
export const UNSET = [
  "AGENT_CONNECTOR_GROK_EXE",
  "AGENT_CONNECTOR_GROK_ACP_EXE",
  "AGENT_CONNECTOR_GROK_ACP_WORKSPACE",
  "AGENT_CONNECTOR_MUSE_EXE",
  "AGENT_CONNECTOR_GROK_TLS_CERT",
  "AGENT_CONNECTOR_GROK_TLS_KEY",
];

/** The environment as it was, for what must know the user's real folders to keep out of them (test/team/demo.ts). */
export const REAL_ENV: Readonly<NodeJS.ProcessEnv> = { ...process.env };

const { AC_TEST_HOMES: given } = process.env;
/** Whether a test set this one itself, in the folder it named. */
const isGiven = (name: string) => Boolean(given && process.env[name] && resolve(process.env[name]).startsWith(resolve(given) + sep));

export const HOMES_ROOT = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-team-homes-")));
for (const [name, folder] of Object.entries(HOMES)) {
  const dir = join(HOMES_ROOT, folder);
  mkdirSync(dir, { recursive: true });
  if (!isGiven(name)) process.env[name] = dir;
}
for (const name of UNSET) if (!isGiven(name)) delete process.env[name];
// No Codex on this computer is started to ask what it trusts.
process.env.AGENT_CONNECTOR_NO_CODEX_TRUST = "1";
process.once("exit", () => {
  try {
    rmSync(HOMES_ROOT, { recursive: true, force: true, maxRetries: 2, retryDelay: 50 });
  } catch {} // Something still reads there. It is empty, and in the temporary folder.
});
