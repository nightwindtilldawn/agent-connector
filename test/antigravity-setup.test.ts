// The setup tool (experiments/antigravity-acp/agy-setup.mjs), rehearsed with an unsigned stand-in client and
// piped answers. No real client, account or network is used.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { antigravityPolicy } from "../src/antigravity-cli.ts";
import { antigravitySettings } from "../src/antigravity-cli-policy.ts";
import { openDb } from "../src/db.ts";
import { qualified } from "../src/native-policy.ts";
import { catalogAt, catalogPath } from "../src/native-releases.ts";
import { Registry } from "../src/registry/registry.ts";
import { buildAntigravityClient } from "./fixtures/antigravity-client.ts";
import { freePort } from "./workbench-client.ts";

const windows = { skip: process.platform !== "win32" || process.arch !== "x64", timeout: 120_000 };
const tool = fileURLToPath(new URL("../experiments/antigravity-acp/agy-setup.mjs", import.meta.url));
const MODEL = "gemini-fixture-high";

let built: Awaited<ReturnType<typeof buildAntigravityClient>> | undefined;
before(async () => {
  if (!windows.skip) built = await buildAntigravityClient();
});
after(() => built?.remove());

async function setup(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "agy-setup-")));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const data = join(root, "data");
  const sessions = join(root, "local", "AgentConnector", "AntigravitySessions");
  mkdirSync(data);
  openDb(join(data, "ledger.db")).close();
  const env = {
    ...process.env,
    LOCALAPPDATA: join(root, "local"),
    AGENT_CONNECTOR_DATA: data,
    AGENT_CONNECTOR_PORT: String(await freePort()),
    AC_ANTIGRAVITY_SETUP_REHEARSAL: "1",
    GEMINI_API_KEY: "synthetic",
  };
  const run = (args: string[], answers: string[] = [], patch: Record<string, string> = {}) =>
    new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
      const child = spawn(process.execPath, [tool, ...args], { env: { ...env, ...patch }, windowsHide: true, stdio: "pipe" });
      let stdout = "",
        stderr = "";
      child.stdout.on("data", (chunk) => (stdout += chunk));
      child.stderr.on("data", (chunk) => (stderr += chunk));
      child.stdin.on("error", () => {});
      child.stdin.end(answers.join("\n") + "\n");
      child.once("close", (status) => resolve({ status, stdout, stderr }));
    });
  const ok = async (args: string[], answers: string[] = []) => {
    const result = await run(args, answers);
    assert.equal(result.status, 0, args.join(" ") + "\n" + result.stdout + result.stderr);
    return result.stdout;
  };
  const refused = async (reason: RegExp, args: string[], answers: string[] = [], patch: Record<string, string> = {}) => {
    const result = await run(args, answers, patch);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, reason);
    return result.stdout;
  };
  const modes = () => {
    const db = openDb(join(data, "ledger.db"));
    try {
      const registry = new Registry(db);
      return catalogAt(catalogPath(data, antigravityPolicy), antigravityPolicy).flatMap((release) =>
        antigravityPolicy.conversations.filter((mode) => qualified(antigravityPolicy, registry, release, mode)),
      );
    } finally {
      db.close();
    }
  };
  const exchanges = () => {
    const folder = join(sessions, "rehearsal-exchanges");
    return readdirSync(folder).map((name) => readFileSync(join(folder, name), "utf8"));
  };
  const prompts = () => {
    const file = join(sessions, "home", "events.txt");
    return existsSync(file)
      ? readFileSync(file, "utf8")
          .split("\n")
          .filter((line) => line === "session/prompt").length
      : 0;
  };
  return { root, data, sessions, run, ok, refused, modes, exchanges, prompts };
}

test("the setup goes from a client file to reviewed session types, one confirmed step at a time", windows, async (t) => {
  const f = await setup(t);
  assert.match(await f.ok(["check"]), /Client: {5}none yet/);
  assert.equal(readFileSync(join(f.sessions, "home", ".gemini", "antigravity-cli", "settings.json"), "utf8"), antigravitySettings);
  await f.refused(/no checked client/, ["models"]);
  await f.ok(["client", built!.exe]);
  await f.refused(/list the models first/, ["exchange"], [MODEL, "send"]);
  assert.match(await f.ok(["models"]), /Antigravity CLI 1\.2\.3 offers:\s+gemini-default[\s\S]+gemini-fixture-high/);
  await f.refused(/no supervised exchange has passed/, ["review"], []);
  assert.equal(f.prompts(), 0);

  // Only the exact word sends, and a model that was not listed is asked for again.
  await f.refused(/not confirmed\. Nothing was sent/, ["exchange"], ["gemini-guess", MODEL, "yes"]);
  assert.equal(f.prompts(), 0);
  assert.match(await f.ok(["exchange"], [MODEL, "send"]), /Answer: AC_AGY_OK_01/);
  await f.refused(/already sent with this client and model/, ["exchange"], [MODEL, "send"]);
  assert.equal(f.prompts(), 1);

  // An owner conversation needs the first exchange. The other types also need the permission check.
  const start = ["", MODEL];
  await f.refused(/need the permission check/, ["review"], start);
  // One of the two requests is not enough, although it was declined and the turn ended well.
  const partial = join(f.sessions, "home", "one-step");
  writeFileSync(partial, "");
  assert.match(await f.refused(/did not go as expected/, ["exchange", "tools"], [MODEL, "send"]), /declined: 1\.[\s\S]*the command: no/);
  rmSync(partial);
  await f.refused(/need the permission check/, ["review"], start);
  assert.match(await f.ok(["exchange", "tools", "--again"], [MODEL, "send"]), /asked and declined: 2\. {3}File created: no[\s\S]*the command: yes/);
  const kept = f.exchanges().join("\n");
  assert.match(kept, /"kind": "execute"[\s\S]*"command": "<string>"/);
  assert.equal(/echo ok|declined\.|AC_AGY_OK/.test(kept), false, "a record holds no text");

  // A record of an earlier form of the check, or one without its evidence, supports no review.
  const folderOf = join(f.sessions, "rehearsal-exchanges");
  for (const name of readdirSync(folderOf).filter((n) => n.endsWith("-tools.json"))) {
    const text = readFileSync(join(folderOf, name), "utf8");
    if (!JSON.parse(text).passed) continue;
    for (const change of [{ check: undefined }, { check: 1 }, { both: undefined }, { ran: undefined }, { ran: true }]) {
      writeFileSync(join(folderOf, name), JSON.stringify({ ...JSON.parse(text), ...change }));
      await f.refused(/need the permission check/, ["review"], start);
    }
    writeFileSync(join(folderOf, name), text);
  }

  // Owner and collaboration pass, coding is skipped, and agent-started turns need their own word.
  const review = await f.ok(["review"], [...start, "pass", "skip", "pass", "peers", "RECORD"]);
  assert.match(review, /TO BE RECORDED AS A REHEARSAL: owner, collaboration/);
  assert.deepEqual(f.modes(), ["owner", "collaboration"]);
  assert.match(await f.ok(["review", "coding"], [...start, "pass", "RECORD"]), /the current review's time/);
  assert.deepEqual(f.modes(), ["owner", "coding", "collaboration"]);
  // The cited checks exist, and every text says it is a rehearsal.
  const folder = join(f.sessions, "reviews");
  const reports = readdirSync(folder).flatMap((sitting) =>
    readdirSync(join(folder, sitting))
      .filter((name) => name.startsWith("reviewed-"))
      .map((name) => JSON.parse(readFileSync(join(folder, sitting, name), "utf8"))),
  );
  assert.equal(reports.length, 3);
  for (const report of reports) {
    assert.match(report.firstExchange, /^REHEARSAL, stand-in client: .*-reply\.json$/);
    for (const { evidence } of Object.values(report.results) as { evidence: string }[]) {
      assert.match(evidence, /^REHEARSAL \d{4}-\d\d-\d\d, no owner decision\. /);
      assert.ok(evidence.length <= 200);
    }
  }
});

test("a failed exchange is kept, is not repeated by itself and supports no review", windows, async (t) => {
  const f = await setup(t);
  await f.ok(["client", built!.exe]);
  await f.ok(["models"]);
  writeFileSync(join(f.sessions, "home", "answer.txt"), "something else");
  await f.refused(/did not go as expected/, ["exchange"], [MODEL, "send"]);
  assert.equal(f.prompts(), 1);
  assert.equal(JSON.parse(f.exchanges()[0]).passed, false);
  await f.refused(/already sent/, ["exchange"], [MODEL, "send"]);
  await f.refused(/no supervised exchange has passed/, ["review", "owner"], ["", MODEL, "pass", "RECORD"]);
  assert.deepEqual(f.modes(), []);
  rmSync(join(f.sessions, "home", "answer.txt"));
  await f.ok(["exchange", "--again"], [MODEL, "send"]);
  assert.equal(f.prompts(), 2);
  // Signed out, a session does not start and nothing is recorded as sent.
  writeFileSync(join(f.sessions, "home", "signed-out"), "");
  await f.refused(/sign in first/, ["models"]);
  await f.refused(/the session did not start/, ["exchange", "tools"], [MODEL, "send"]);
  assert.equal(f.exchanges().length, 2);
  assert.equal(f.prompts(), 2);
});

test("a rehearsal starts no signed client, and a real step needs a person and a signed client", windows, async (t) => {
  const f = await setup(t);
  // Node is signed. The rehearsal refuses it and the real step does not know its signer.
  await f.refused(/only an unsigned/, ["client", process.execPath]);
  const real = { AC_ANTIGRAVITY_SETUP_REHEARSAL: "0" };
  await f.refused(/not signed by Google LLC/, ["client", built!.exe], [], real);
  await f.ok(["client", built!.exe]);
  await f.refused(/a rehearsal has no sign-in/, ["login"]);
  // What a rehearsal prepared does not count outside it, and piped input is refused there.
  for (const step of ["login", "models", "exchange", "review"]) await f.refused(/needs a person|no checked client/, [step], [], real);
  // A client file that changed after its check is no longer used.
  const state = JSON.parse(readFileSync(join(f.sessions, "rehearsal-setup.json"), "utf8"));
  appendFileSync(state.client.path, "x");
  await f.refused(/no checked client yet, or its file changed/, ["models"]);
  assert.equal(f.prompts(), 0);
});
