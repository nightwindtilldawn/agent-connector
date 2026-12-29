// The acceptance rehearsal (test/development-rehearsal.ts), with the engine started again after every step of it.
import { openRehearsal, rehearse, type Step, STEPS } from "./development-rehearsal.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { quietly } from "./team/harness.ts";

test("three agents, a conflict, a failed check, an integration, a deployment and the way back, with a restart after every step", (t) =>
  quietly(async () => {
    const r = await openRehearsal(t);
    const passed: Step[] = [];
    const began = process.hrtime.bigint(); // the other clocks are held
    try {
      await rehearse(r, async (step) => {
        const known = async () => {
          const { branches, overlaps, failures, integrations } = await r.view();
          return { branches, overlaps, failures, integrations, deployments: (await r.h.owner.read("/api/v1/deployments")).deployments };
        };
        const before = await known();
        await r.restart();
        assert.deepEqual(await known(), before, `after "${step}" the engine knows what it knew`);
        passed.push(step);
        t.diagnostic(`${step}: ${Number(process.hrtime.bigint() - began) / 1e9} s`);
      });
    } finally {
      await r.h.close();
    }
    assert.deepEqual(passed, [...STEPS]);
  }));
