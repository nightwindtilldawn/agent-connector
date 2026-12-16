import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { GeneratedScript, validateTurn } from "../experiments/shared-memory-p0/codex-loopback.ts";
import { CodexReceiverFailure, lookupDispatcher, receiverRuntime, runCodexReceiver } from "../experiments/shared-memory-p0/codex-receiver.ts";
import type { CodexReceiverInput } from "../experiments/shared-memory-p0/codex-wire.ts";
import { trialDigest } from "../experiments/shared-memory-p0/trial.ts";
import { PUSHED_CONTEXT_FRAME } from "../src/tool-text.ts";

function fixture() {
  const controller = new AbortController();
  const rows = ["new", "old"].map((body, i) => ({
    source: "generated",
    revision: body + "-revision",
    digest: createHash("sha256").update(body).digest("hex"),
    visible: true,
    observedAt: 2 - i,
    body,
  }));
  const keys = rows.map(({ source, revision, digest }) => ({ source, revision, digest }));
  const input: CodexReceiverInput = {
    prompt: "Generated practice task.",
    frame: null,
    now: () => Math.floor(performance.now()),
    signal: controller.signal,
    catalogue: () => ({ catalogue: keys, annotations: {} }),
    read: (key) => {
      const row = rows.find((r) => key.source === r.source && key.revision === r.revision && key.digest === r.digest);
      return row ? { found: true, row } : { found: false };
    },
    tokenLimit: 60,
    toolLimit: 3,
  };
  return { input, controller, rows, keys };
}

const empty =
  PUSHED_CONTEXT_FRAME +
  "\n\n" +
  JSON.stringify({ schema: "synthetic-p0/1", authorizedEnrollment: "00000000-0000-4000-8000-000000000001", entries: [], unresolved: [] });

test("generic dispatch allows read before catalogue, historical lookup and exact denial, within a single budget", () => {
  const { input, keys, rows } = fixture();
  const lookup = lookupDispatcher(input);
  assert.deepEqual(JSON.parse(lookup("study_lookup", keys[1])), { found: true, row: rows[1] });
  assert.deepEqual(JSON.parse(lookup("study_catalogue", {})), input.catalogue());
  assert.deepEqual(JSON.parse(lookup("study_lookup", { ...keys[0], digest: keys[1].digest })), { found: false });
  assert.throws(() => lookup("study_catalogue", {}));
});

test("unknown operations and malformed requests cannot call the projection", () => {
  const { input, keys } = fixture();
  let requests = 0;
  const dispatch = () =>
    lookupDispatcher({
      ...input,
      catalogue: () => {
        requests++;
        return input.catalogue();
      },
      read: (key) => {
        requests++;
        return input.read(key);
      },
    });
  assert.throws(() => dispatch()("memory_read_reference", keys[0]));
  assert.throws(() => dispatch()("study_catalogue", { extra: "hidden" }));
  for (const invalid of [{}, { ...keys[0], extra: "" }, { ...keys[0], source: " " }, { ...keys[0], revision: 9 }, { ...keys[0], digest: "fake" }]) {
    assert.throws(() => dispatch()("study_lookup", invalid));
  }
  assert.equal(requests, 0);
});

test("a modified body, substituted key, hidden revision or data in a denial never returns", () => {
  const { input, rows, keys } = fixture();
  for (const row of [rows[1], { ...rows[0], body: "modified" }, { ...rows[0], visible: false }]) {
    assert.throws(() => lookupDispatcher({ ...input, read: () => ({ found: true, row }) })("study_lookup", keys[0]));
  }
  assert.throws(() => lookupDispatcher({ ...input, read: () => ({ found: false, row: rows[0] }) })("study_lookup", keys[0]));
});

test("the abort check runs again after a blocking read and before delivery", () => {
  const { input, keys, controller } = fixture();
  const lookup = lookupDispatcher({
    ...input,
    read: (key) => {
      controller.abort();
      return input.read(key);
    },
  });
  assert.throws(() => lookup("study_lookup", keys[0]));
  assert.throws(() => lookup("study_catalogue", {}));
});

test("the private loopback script rejects unauthorized calls, tool drift and completed answers without proof", () => {
  const { input } = fixture();
  const model = new GeneratedScript(input);
  let accessed = false;
  assert.throws(() =>
    model.reply("call_1", "study_catalogue", {}, () => {
      accessed = true;
      return "";
    }),
  );
  assert.equal(accessed, false);
  assert.throws(() => model.respond(JSON.stringify({ model: receiverRuntime.model, reasoning: { effort: "low" }, tools: [], input: [] }), 0, "home"));
  assert.throws(() => model.complete("answer"));
  assert.equal(model.observed, undefined);
  assert.deepEqual(model.usage, []);
});

test("prelaunch checks reject overrides, invalid frames, invalid budgets and cancellation without exposing inputs", async () => {
  const { input, controller } = fixture();
  validateTurn(input.prompt, empty);
  for (const override of [
    { tokenLimit: NaN },
    { toolLimit: -1 },
    { script: "real" },
    { modelUrl: "http://other" },
    { subscription: true },
    { frame: "wrong" },
    { frame: empty + " ".repeat(2048) },
    { prompt: empty },
  ]) {
    await assert.rejects(runCodexReceiver(Object.assign({}, input, override)), { name: "Error", phase: "setup" });
  }
  controller.abort();
  await assert.rejects(runCodexReceiver(input), (err) => {
    assert.ok(err instanceof CodexReceiverFailure);
    assert.equal(err.phase, "cancelled");
    assert.deepEqual(err.partial.events, []);
    assert.ok(!JSON.stringify(err).includes(input.prompt));
    return true;
  });
});

// Explicit local generated qualification only. CI and ordinary unit tests never start a client.
if (process.env.AC_P0_GENERATED_RECEIVER === "1") {
  test("every continuation preserves earlier result IDs, including the final native request", async (t) => {
    const respond = GeneratedScript.prototype.respond;
    let changeAt = 5;
    let changed = 0;
    t.mock.method(GeneratedScript.prototype, "respond", function (this: GeneratedScript, body: string, atMs: number, home: string) {
      const request = JSON.parse(body);
      if (request.input.length === 10) {
        const previous = request.input[changeAt];
        assert.equal(previous.type, "function_call_output");
        previous.id += "_changed";
        changed++;
        body = JSON.stringify(request);
      }
      return respond.call(this, body, atMs, home);
    });
    for (changeAt of [5, 7]) {
      const { input } = fixture();
      await assert.rejects(runCodexReceiver({ ...input, script: "multiple" }), (error) => {
        assert.ok(error instanceof CodexReceiverFailure && error.phase === "protocol");
        assert.equal(error.partial.usage?.length, 3);
        return true;
      });
    }
    assert.equal(changed, 2);
  });

  test("native generated receiver binds isolated baseline, empty pushes, denials, multiple reads, early answer and abort", async () => {
    const sessions = new Set(),
      workspaces = new Set();
    for (const script of ["last", "multiple", "denial", "early"] as const) {
      const { input, keys } = fixture();
      const frame = script === "last" ? null : empty;
      const seen: unknown[] = [];
      const result = await runCodexReceiver({
        ...input,
        frame,
        script,
        read: (key) => {
          seen.push(key);
          return input.read(key);
        },
      });
      sessions.add(result.threadId);
      workspaces.add(result.workspaceDigest);
      assert.equal(result.workspaceSnapshotDigest, trialDigest([]));
      assert.equal(result.toolsDigest, receiverRuntime.toolsDigest);
      assert.equal(result.frame, frame);
      assert.equal(result.prompt, input.prompt);
      assert.ok(result.boundAtMs <= result.requestAtMs && result.requestAtMs <= result.terminalAtMs);
      const calls = { last: 2, multiple: 3, denial: 2, early: 0 }[script];
      assert.equal(result.events.filter((e) => e.method === "item/tool/call").length, calls);
      assert.deepEqual(
        result.usage,
        Array.from({ length: calls + 1 }, () => ({ total_tokens: 15 })),
      );
      if (script === "denial") {
        assert.equal(seen.length, 1);
        assert.notDeepEqual(seen[0], keys[1]);
      } else assert.deepEqual(seen, script === "last" ? [keys[1]] : script === "multiple" ? keys : []);
    }
    assert.equal(sessions.size, 4);
    assert.equal(workspaces.size, 4);
    const { controller, input } = fixture();
    await assert.rejects(
      runCodexReceiver({
        ...input,
        catalogue: () => {
          controller.abort();
          return input.catalogue();
        },
      }),
      (err) => {
        assert.ok(err instanceof CodexReceiverFailure && err.phase === "cancelled");
        assert.equal(err.partial.events?.at(-1)?.method, "item/tool/call");
        assert.equal(err.partial.usage?.length, 1);
        assert.ok(!JSON.stringify(err).includes(input.prompt));
        return true;
      },
    );
    for (const limits of [{ toolLimit: 1 }, { tokenLimit: 29 }]) {
      const { input } = fixture();
      await assert.rejects(runCodexReceiver({ ...input, ...limits }), (err) => {
        assert.ok(err instanceof CodexReceiverFailure && err.phase === "protocol");
        assert.deepEqual(err.partial.usage, [{ total_tokens: 15 }]);
        assert.equal(err.partial.events?.filter((e) => e.method === "item/tool/call").length, 1);
        return true;
      });
    }
  });
}
