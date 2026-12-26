// The workbench is told once when the owner changes who may message whom, and not when nothing changed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { handleMessagingWorkbench } from "../src/messaging/workbench-api.ts";

const pairs = "/api/v1/messaging/pairs";
const contact = "/api/v1/messaging/contact";
const routes = [
  ["the settings", "/api/v1/policy", "PUT", { enabled: true }, 400],
  ["the settings, by their older route", "/api/v1/messaging/policy", "POST", { enabled: true }, 400],
  ["a project selected for first contact", contact, "POST", { action: "add", confirmed: true, confirmation: "token" }, 409],
  ["a selected project removed", contact, "POST", { action: "remove", revision: "r" }, 409],
  ["a pair approved", pairs, "POST", { action: "approve", a: "alpha:1", b: "beta:2" }, 400],
  ["a pair revoked", pairs, "POST", { action: "revoke", a: "alpha:1", b: "beta:2" }, 400],
] as const;

for (const [name, path, method, body, refusal] of routes)
  test(`one policy event after a change, none after a refusal: ${name}`, async () => {
    const run = async (done: boolean, messenger = true) => {
      const said: string[] = [];
      const deps = {
        projects: { approvePair: () => done, revokePair: () => done, consents: { add: () => done, remove: () => done } },
        policy: { get: () => ({ firstContactApproval: true }), update: () => (done ? { ok: true, policy: {} } : { ok: false, problems: ["no"] }) },
        messenger: messenger
          ? {
              audit: { record() {} },
              emit: (event: string, value: { schema: string; type: string; at: number }) => {
                assert.deepEqual([event, Object.keys(value), value.schema, value.type], ["policy", ["schema", "type", "at"], "policy-event/1", "changed"]);
                assert.ok(Math.abs(Date.now() - value.at) < 60_000);
                said.push("event");
              },
            }
          : undefined,
        readBody: async () => body,
        json: (_res: unknown, status: number) => said.push(String(status)),
      };
      assert.equal(await handleMessagingWorkbench({} as any, {} as any, path, method, deps as any), true);
      return said;
    };
    assert.deepEqual(await run(true), ["event", "200"], "said before the answer");
    assert.deepEqual(await run(false), [String(refusal)]);
    assert.deepEqual(await run(true, false), ["200"], "without messaging there's no one to tell");
  });
