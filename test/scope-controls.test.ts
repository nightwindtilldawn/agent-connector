import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { ScopeRequest } from "../src/api-types.ts";
import { applyReviewedScope, reviewScope } from "../web/src/scope-actions.ts";

const vite = await createServer({ configFile: "web/vite.config.ts", appType: "custom", server: { middlewareMode: true, ws: false, watch: null } });
after(() => vite.close());
const { ProjectRoles, ScopeControls } = await vite.ssrLoadModule("/src/ScopeControls.tsx");
const names = {
  titleOf: (key: string) => key.split(":")[1],
  provider: () => "Example Provider",
  face: () => null,
  identity: (key: string) => key,
  project: "A",
};
const grant = {
  project: "A",
  id: "g",
  label: "Leader",
  state: "live",
  session: "sample:project-user",
  actions: [{ action: "offer", usable: false, requires: "corroborated" }],
};
const scoped = { ...grant, id: "g2", scope: "w", session: "sample:stream-user", verified: true };
const board = {
  projects: [{ project: "A", mode: "allow" }],
  designations: [grant, { ...grant, id: "x", project: "B", session: "sample:foreign" }, { ...grant, id: "y", state: "ended", session: "sample:ended-user" }],
  roles: [{ id: "leader" }],
  roleScopes: {
    grants: [scoped, { ...scoped, id: "z", scope: "other", session: "sample:outside" }],
    ended: [],
    tasks: [{ task: "t", scope: "w", suspended: true, verified: false }],
  },
  tasks: [{ id: "t", title: "Task in scope" }],
};

test("project roles remain a separate read-only list of current holders with eligibility", () => {
  const render = (data: object, project = "A") => renderToStaticMarkup(createElement(ProjectRoles, { ...names, project, board: data }));
  const html = render(board);
  assert.match(html, /Project roles.*project tasks only.*Leader.*Example Provider.*project-user.*offer unavailable.*corroborated/);
  assert.doesNotMatch(html, /Assign role|Remove role|foreign|ended-user|stream-user/);
  assert.match(render({}), /Roles unavailable/);
  assert.match(render({ ...board, designations: [] }), /No live project roles/);
  assert.equal(render(board, ""), "");
});

test("workstream roles keep task delegation separate, with visible assignment and disabled reasons", () => {
  const render = (data: object, state = "active", task?: string) =>
    renderToStaticMarkup(
      createElement(ScopeControls, {
        ...names,
        board: data,
        scope: task ? undefined : "w",
        streams: [{ id: "w", name: "Bench", state, project: "A" }],
        task,
        refresh() {},
        inspect() {},
      }),
    );
  const html = render(board);
  assert.match(html, /Workstream roles.*Assign role.*Leader.*Example Provider.*stream-user.*Delegated tasks.*Suspended.*Task in scope.*Suspend scope/);
  assert.doesNotMatch(html, /project-user|foreign|outside|Delegate task|Confirm assignment/);
  assert.match(render(board, "archived"), /disabled="".*Assign role.*requires an active workstream/);
  assert.match(render({ ...board, projects: [{ project: "A", mode: "off" }] }), /disabled="".*Assign role.*Enable agents/);
  assert.match(render({ ...board, roles: [{ id: "team", team: true }] }), /disabled="".*Assign role.*No roles available/);
  assert.match(render({ ...board, roleScopes: { ...board.roleScopes, grants: [] } }), /Assign role.*No roles assigned to this workstream/);
  const task = render(board, "active", "t");
  assert.match(task, /Delegated to Bench · Suspended.*Delegate task.*Review delegation/);
  assert.doesNotMatch(task, /Assign role|Suspend scope/);
});

test("scope changes preview the exact request, then submit only its token and surface stale or unconfirmed outcomes", async () => {
  const original = globalThis.fetch;
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => "0".repeat(64) } });
  const calls: unknown[] = [];
  const grant: ScopeRequest = { kind: "grant", project: "A", scope: "w", session: "sample:stream-user", role: "leader" };
  const remove: ScopeRequest = { kind: "remove", project: "A", scope: "w", designation: "g2" };
  const result = { request: grant, token: "once", blocked: false, name: "Bench", actions: ["offer"], affected: [], work: [] };
  let response = () => Response.json({ ok: true, result });
  try {
    globalThis.fetch = async (url, init) => {
      assert.equal(url, "/api/v1/working-state/designations");
      calls.push(JSON.parse(String(init?.body)));
      return response();
    };
    const summary = await reviewScope(grant);
    assert.deepEqual(calls, [{ action: "scope-preview", request: grant }]);
    await assert.rejects(applyReviewedScope({ ...summary, blocked: true }), /Review this action again/);
    assert.equal(calls.length, 1);
    response = () => Response.json({ error: "Work or permissions changed." }, { status: 409 });
    await assert.rejects(applyReviewedScope(summary), /Work or permissions changed/);
    assert.deepEqual(calls.at(-1), { action: "scope-apply", token: "once" });
    response = () => Response.json({ ok: true, result });
    for (const request of [remove, { ...grant, scope: "other" }, { ...grant, role: "other" }, { ...grant, session: "sample:other" }]) {
      await assert.rejects(reviewScope(request), /did not match/);
    }
    response = () => Response.json({ ok: true, result: { ...result, request: remove, token: "remove" } });
    const removal = await reviewScope(remove);
    response = () => Response.json({ ok: true, result: { state: "applied" } });
    await applyReviewedScope(removal);
    assert.deepEqual(calls.slice(-2), [
      { action: "scope-preview", request: remove },
      { action: "scope-apply", token: "remove" },
    ]);
    response = () => Response.json({});
    await assert.rejects(applyReviewedScope({ ...removal, token: "missing" }), /not confirmed/);
  } finally {
    globalThis.fetch = original;
    if (previous) Object.defineProperty(globalThis, "localStorage", previous);
    else Reflect.deleteProperty(globalThis, "localStorage");
  }
});
