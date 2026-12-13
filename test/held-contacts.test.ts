import { test } from "node:test";
import assert from "node:assert/strict";
import { claimAnnouncement, contacts, contactSignals, outcome, releaseLabel } from "../web/src/heldContacts.ts";

test("first contact: inbox snapshots are silent and both directions keep the original interval", () => {
  const first = { id: "m-1", contactInterval: "m-1" };
  const reverse = { id: "m-2", contactInterval: "m-1" };
  const unrelated = { id: "m-3", contactInterval: "m-3" };
  const inbox = contacts([first, unrelated, reverse]);
  assert.equal(inbox.size, 2);
  assert.deepEqual(inbox.get("m-1"), [first, reverse]);
  assert.deepEqual([...contacts([reverse]).keys()], ["m-1"]);

  const events = contactSignals();
  const held = { schema: "message-event/1", type: "held", messageId: first.id, firstContact: true };
  const arrived = JSON.stringify(held);
  const olderRead = events.snapshot();
  events.receive(arrived);
  events.receive(arrived);
  assert.deepEqual(olderRead, []);
  events.acknowledge(olderRead);
  const failedRead = events.snapshot();
  assert.deepEqual(failedRead, [first.id]);
  const retry = events.snapshot();
  assert.deepEqual(retry, [first.id], "a failed fetch leaves the live signal pending");
  events.acknowledge(retry);
  events.receive(JSON.stringify({ ...held, firstContact: undefined, messageId: reverse.id }));
  events.receive(JSON.stringify({ ...held, firstContact: undefined }));
  events.receive(JSON.stringify({ ...held, schema: "policy-event/1" }));
  events.receive(JSON.stringify({ ...held, type: "expired" }));
  events.receive("malformed");
  assert.deepEqual(events.snapshot(), []);
  assert.deepEqual(contactSignals().snapshot(), [], "restoring a page never replays the group");
  events.receive(JSON.stringify({ ...held, messageId: "m-4" }));
  assert.deepEqual(events.snapshot(), ["m-4"]);
});

test("first contact: two windows sharing storage announce once, another device independently, storage failure stays silent", async (t) => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else Reflect.deleteProperty(globalThis, "localStorage");
  });
  const device = () => {
    const data = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => data.set(key, value) },
    });
  };
  device();
  const sameDevice = await Promise.all([claimAnnouncement("m-1"), claimAnnouncement("m-1")]);
  assert.equal(sameDevice.filter(Boolean).length, 1);
  assert.equal(await claimAnnouncement("m-1"), false);
  assert.equal(await claimAnnouncement("m-4"), true);
  device();
  assert.equal(await claimAnnouncement("m-1"), true);
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: undefined });
  assert.equal(await claimAnnouncement("m-1"), false);
});

test("first contact: separate approval and delivery outcomes, even with another hold pending", () => {
  assert.equal(releaseLabel(false), "Approve pair and send this message");
  assert.equal(releaseLabel(true), "Send this message");
  assert.equal(outcome({ state: "denied", pairApproved: true, reason: "Stopped." }), "Pair approved. Message denied. Stopped.");
  assert.match(outcome({ state: "expired", pairApproved: false }), /^Pair not approved\. Message expired\./);
});
