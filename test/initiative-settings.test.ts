import assert from "node:assert/strict";
import { test } from "node:test";
import { setup, project } from "./initiative-fixture.ts";
import type { InitiativeSettingResult } from "../src/api-types.ts";
test("an unavailable inventory still permits an explicit Off change alone", async () => {
  const { intake, unavailable, rev } = setup();
  const request = (mode: string) => entry(intake.settings({ action: "policy", project, expected: rev(), mode }));
  const stale = request("auto-join");
  unavailable();
  assert.throws(() => intake.settings({ action: "save", token: stale.token }));
  assert.throws(() => request("auto-join"));
  assert.deepEqual((await intake.inbox()).settings[0].allowed, ["off"]);
  intake.settings({ action: "save", token: request("off").token });
  assert.deepEqual((await intake.inbox()).settings, []);
});
test("eligibility and qualification exceptions never lock the owner out of Off", async () => {
  for (const field of ["eligibility", "qualification"]) {
    const { intake, failProbe, rev, caller } = setup();
    caller("test");
    failProbe(field);
    const settings = (await intake.inbox()).settings[0];
    assert.equal(settings.mode, "suggest");
    assert.equal(settings.recipients.length, 0);
    if (field === "qualification") assert.deepEqual(settings.allowed, ["off"]);
    const p = entry(intake.settings({ action: "policy", project, expected: rev(), mode: "off" }));
    intake.settings({ action: "save", token: p.token });
  }
});
test("the server requires the active W1 spelling and Off ends every publication in that write", async () => {
  const { intake, ws, caller, rev, create, db } = setup();
  const c = caller("one");
  const stream = create("Database"),
    archived = create("Archive");
  ws.apply({ action: "archive", workstream: archived, expectedRevision: rev() });
  const audience = (await intake.inbox()).settings[0].recipients;
  const publish = (id: string, name: string) => entry(intake.settings({ action: "publish", project, expected: rev(), stream: id, name, audience }));
  assert.throws(() => publish(archived, "Archive"));
  assert.throws(() => publish(stream, "database"));
  intake.settings({ action: "save", token: publish(stream, "Database").token });
  assert("candidate" in (await c.discover()));
  const snapshot = ws.snapshot();
  assert.equal(rev(), snapshot.revision);
  const p = entry(intake.settings({ action: "policy", project, expected: snapshot.revision, mode: "off" }));
  intake.settings({ action: "save", token: p.token });
  assert.deepEqual((await intake.inbox()).settings[0].shared, []);
  assert.equal(db.prepare("SELECT ended FROM initiative_publications").get()?.ended, snapshot.revision + 1);
});
test("a saved mode outside this release is withdrawable only", async () => {
  const { intake, db, rev } = setup();
  // Simulate opening a future row. No mode setter or autonomous operation exists here.
  db.prepare("UPDATE initiative_roots SET mode='autonomous' WHERE root=?").run(project);
  const view = (await intake.inbox()).settings[0];
  assert.deepEqual(view.allowed, ["off"]);
  assert.deepEqual(view.recipients, []);
  assert.throws(() => intake.settings({ action: "policy", project, mode: "suggest", expected: rev() }));
  const preview = entry(intake.settings({ action: "policy", project, mode: "off", expected: rev() }));
  intake.settings({ action: "save", token: preview.token });
  assert.equal(db.prepare("SELECT mode FROM initiative_roots WHERE root=?").get(project)?.mode, "off");
});
function entry(r: InitiativeSettingResult) {
  assert("token" in r);
  return r;
}
test("owner preview binds the mode and invalidates another window, with no Autonomous control", async () => {
  const { intake, rev, caller, submit, db } = setup();
  const c = caller("one");
  const original = await submit(c, await c.discover());
  const preview = (mode: string) => entry(intake.settings({ action: "policy", project, mode, expected: rev() }));
  assert.throws(() => preview("autonomous"));
  const one = preview("off"),
    two = preview("auto-join");
  assert.equal(one.prior.pending, 1);
  assert.deepEqual(one.prior.allowed, ["off", "suggest", "auto-join"]);
  const before = rev();
  assert.throws(() => intake.settings({ action: "save", mode: "off", token: two.token }));
  assert.equal(rev(), before);
  intake.settings({ action: "save", token: one.token });
  assert.throws(() => intake.settings({ action: "save", token: two.token }));
  assert.equal(intake.pending(original.receipt), undefined);
  assert.equal(db.prepare("SELECT mode FROM initiative_roots").get()?.mode, "off");
  assert.equal((await intake.inbox()).settings[0].recipients.length, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM agent_pair_approvals").get()?.n, 0);
});
test("only the complete engine-verified tuple can enter the finite audience, rechecked at confirmation", async () => {
  const { intake, offered, caller, rev, create } = setup();
  const c = caller("one"),
    other = caller("two");
  const stream = create("Database");
  const current = (await intake.inbox()).settings[0].recipients[0];
  const preview = (audience: unknown[]) => entry(intake.settings({ action: "publish", project, stream, name: "Database", audience, expected: rev() }));
  const commit = (token: string) => intake.settings({ action: "save", token });
  assert.throws(() => preview([{ ...current, provider: "unknown" }]));
  assert.throws(() => preview([{ ...current, extra: true }]));
  assert.throws(() => preview([current, current]));
  const old = preview([current]);
  offered.delete(current.session);
  assert.throws(() => commit(old.token));
  offered.set(c.recipient.session, c.recipient);
  const valid = preview([current]);
  assert(!("candidate" in (await c.discover())));
  commit(valid.token);
  assert("candidate" in (await c.discover()));
  assert(!("candidate" in (await other.discover())));
  assert.deepEqual((await intake.inbox()).settings[0].shared[0].audience, [current]);
  commit(preview([]).token);
  assert(!("candidate" in (await c.discover())));
});
