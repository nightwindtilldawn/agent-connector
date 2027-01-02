// How the deployment command waits for the owner's word (approveThroughEngine in src/deployment/host.ts) while the engine
// can't be reached for a moment. The requests and their rules are the engine's own (src/operations.ts). Only the way
// there is a stand-in, which loses answers where a test says so.
import assert from "node:assert/strict";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { writeFileSync } from "node:fs";
import { openDb } from "../src/db.ts";
import { Refused } from "../src/deployment/carry.ts";
import type { Plan } from "../src/deployment/history.ts";
import { approveThroughEngine } from "../src/deployment/host.ts";
import { OperationError, Operations, REQUEST_MS } from "../src/operations.ts";
import { tempDir } from "./temp-dir.ts";

const planOf = (n: number) =>
  ({
    id: `00000000-0000-4000-8000-00000000000${n}`,
    kind: "deployment",
    digest: "d".repeat(64),
    body: { to: { commit: "c".repeat(40), tree: "e".repeat(40) } },
  }) as unknown as Plan;
const plan = planOf(1);

/** What becomes of a call: its answer is lost, before or after the engine did it, or cut in the middle, or it is an error. */
type Fault = "before" | "after" | "half" | "error" | null;
interface Call {
  action: string;
  n: number;
}

function engineFor(t: TestContext, fault: (call: Call) => Fault = () => null, clock: () => number = Date.now) {
  const dir = tempDir(t, "ac-approval-");
  const db = openDb(":memory:");
  const ops = new Operations(db, clock, () => null);
  const calls: string[] = [];
  const said: string[] = [];
  let server: Server | null = null;
  const answer = (res: ServerResponse, status: number, body: unknown) =>
    void res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  const stop = async () => {
    const was = server;
    server = null;
    if (!was) return;
    const closed = new Promise((done) => was.close(done));
    was.closeAllConnections();
    await closed;
  };
  /** Starts it, on a port and with a key of its own, as every start of the engine has. */
  const start = async () => {
    const key = `key-${Math.random()}`;
    server = createServer(async (req, res) => {
      let text = "";
      for await (const part of req) text += part;
      const [, , , , , id, action = "request"] = req.url!.split("/");
      calls.push(action);
      if (req.headers["x-hook-key"] !== key) return answer(res, 403, { error: "missing or wrong hook key" });
      const lost = fault({ action, n: calls.filter((c) => c === action).length });
      if (lost === "before") return void req.socket.destroy();
      if (lost === "error") return answer(res, 500, { error: "database is locked" });
      const body = JSON.parse(text);
      const secret = req.headers["x-operation-secret"];
      let result: unknown;
      try {
        if (action === "request") result = ops.request(body.operation, body.scope, body.secretHash);
        else if (action === "view") result = ops.own(id, secret);
        else if (action === "step") result = ops.step(id, secret, body.use, body.step);
        else result = ops.end(id, secret);
      } catch (error) {
        if (!(error instanceof OperationError)) throw error;
        return answer(res, 409, { error: error.message, code: error.code });
      }
      if (lost === "after") return void req.socket.destroy();
      if (lost !== "half") return answer(res, 200, result);
      res.writeHead(200, { "content-type": "application/json", "content-length": "5000" });
      res.write(JSON.stringify(result).slice(0, 20), () => req.socket.destroy());
    });
    await new Promise<void>((done) => server!.listen(0, "127.0.0.1", done));
    const { port } = server.address() as AddressInfo;
    writeFileSync(join(dir, "server.json"), JSON.stringify({ port, pid: process.pid, hookKey: key, instance: "test" }));
  };
  t.after(async () => {
    await stop();
    db.close();
  });
  const open = () => ops.board(true).open;
  const decide = (approve: boolean) => {
    const [r] = open();
    ops.decideRequest({ request: r!.id, operation: r!.operation, digest: r!.digest }, approve);
  };
  const revoke = (r: ReturnType<typeof open>[number]) => ops.revoke({ request: r.id, operation: r.operation, digest: r.digest });
  /** Waits for what the command does by itself. */
  const until = async (what: () => boolean) => {
    for (const end = Date.now() + 10_000; !what(); await new Promise((done) => setTimeout(done, 5))) assert.ok(Date.now() < end, "it didn't come to that");
  };
  const looks = () => calls.filter((c) => c === "view").length;
  const steps = () => Number(db.prepare("SELECT count(*) AS n FROM operation_steps").get()!.n);
  return { start, stop, open, decide, revoke, until, looks, steps, calls, said, ask: (p = plan) => approveThroughEngine(dir, p, (s) => said.push(s), 5) };
}

test("the wait for the owner goes on when an answer to it is lost, cut in the middle or an error", async (t) => {
  const faults: Fault[] = [null, "before", "after", "half", "error"];
  const e = engineFor(t, ({ action, n }) => (action === "view" ? (faults[n - 1] ?? null) : null));
  await e.start();
  const asked = e.ask();
  await e.until(() => e.looks() > faults.length);
  e.decide(true);
  const approved = await asked;
  assert.deepEqual([approved?.kind, approved?.digest], ["approved", plan.digest]);
  // One request, its one step, and nothing left open.
  assert.deepEqual([e.calls.filter((c) => c !== "view"), e.steps(), e.open().length], [["request", "step", "end"], 1, 0]);
  // The request, that no answer came, and that it does again: once each, and not at every look.
  assert.equal(e.said.length, 3, e.said.join("\n"));
});

test("the wait goes on with an app that was started again meanwhile, on another port and with another key", async (t) => {
  const e = engineFor(t);
  await e.start();
  const asked = e.ask();
  await e.until(() => e.looks() > 1);
  await e.stop();
  await new Promise((done) => setTimeout(done, 50));
  await e.start();
  const looks = e.looks();
  await e.until(() => e.looks() > looks + 1);
  e.decide(true);
  assert.equal((await asked)?.kind, "approved");
  assert.deepEqual([e.steps(), e.open().length], [1, 0]);
});

test("a no of the owner is still a no after a lost answer", async (t) => {
  const e = engineFor(t, ({ action, n }) => (action === "view" && n === 2 ? "before" : null));
  await e.start();
  const asked = e.ask();
  await e.until(() => e.looks() > 2);
  e.decide(false);
  assert.equal(await asked, null);
  assert.equal(e.steps(), 0);
});

test("the wait ends with the request where the app stays away", async (t) => {
  // By the engine's clock the request was made almost as long ago as one lasts.
  const e = engineFor(
    t,
    () => null,
    () => Date.now() - REQUEST_MS + 400,
  );
  await e.start();
  const asked = e.ask();
  const ended = assert.rejects(asked, (error: Error) => error instanceof Refused && /no answer/i.test(error.message));
  await e.until(() => e.looks() > 1);
  await e.stop();
  await ended;
  assert.equal(e.steps(), 0);
});

test("nothing starts when the answer to the step is lost: it isn't asked twice, and the next request isn't held up", async (t) => {
  for (const [lost, spent] of [
    ["before", 0],
    ["after", 1],
  ] as const) {
    const e = engineFor(t, ({ action, n }) => (action === "step" && n === 1 ? lost : null));
    await e.start();
    const asked = e.ask();
    const ended = assert.rejects(asked, (error: Error) => error instanceof Refused && /no answer/i.test(error.message));
    await e.until(() => e.looks() > 0);
    e.decide(true);
    await ended;
    assert.deepEqual([e.calls.filter((c) => c === "step").length, e.steps(), e.open().length], [1, spent, 0]);
    const next = e.ask(planOf(2));
    await e.until(() => e.open().length === 1);
    e.decide(true);
    assert.equal((await next)?.kind, "approved");
  }
});

test("an approval taken back before it is used is a no, with the engine's reason", async (t) => {
  let revoke = () => {};
  const e = engineFor(t, ({ action }) => {
    if (action === "step") revoke();
    return null;
  });
  revoke = () => {
    const [r] = e.open();
    e.revoke(r!);
  };
  await e.start();
  const asked = e.ask();
  const ended = assert.rejects(asked, (error: Error) => error instanceof Refused && /request revoked/.test(error.message));
  await e.until(() => e.looks() > 0);
  e.decide(true);
  await ended;
  // The engine says that it is over, so there is nothing to warn of.
  assert.deepEqual([e.steps(), e.open().length, e.said.length], [0, 0, 1]);
});

test("where the answer to the request itself is lost, the owner is told that one may be open, and it isn't asked again", async (t) => {
  for (const lost of ["after", "half"] as const) {
    const e = engineFor(t, ({ action, n }) => (action === "request" && n === 1 ? lost : null));
    await e.start();
    await assert.rejects(
      e.ask(),
      (error: Error) =>
        error instanceof Refused && /Nothing was begun\. A request may be open all the same/.test(error.message) && /under Operations/.test(error.message),
    );
    assert.deepEqual([e.calls, e.steps(), e.open().length], [["request"], 0, 1]);
    // The engine's own no to the next one is passed on as it is.
    await assert.rejects(e.ask(planOf(2)), (error: Error) => error instanceof Refused && error.message === "Refused: another request is open.");
  }
});

test("a no of the engine that leaves the request open ends the wait, and the owner is told of it", async (t) => {
  let back = 0;
  const e = engineFor(
    t,
    ({ action, n }) => {
      if (action === "view" && n === 2) back = 60_000;
      return null;
    },
    () => Date.now() - back,
  );
  await e.start();
  await assert.rejects(e.ask(), (error: Error) => error instanceof Refused && /clock went back/.test(error.message));
  back = 0;
  assert.deepEqual([e.calls, e.steps(), e.open().length], [["request", "view", "view", "end"], 0, 1]);
  assert.match(e.said.at(-1)!, /may still be open.*under Operations/);
});
