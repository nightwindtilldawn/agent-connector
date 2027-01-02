// What the Team page says of the readiness check (web/src/team-overnight-view.ts; docs/team-overnight.md): the
// engine's lines as status lines, what stops the run first kept in view, and nothing of its own.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { OVERNIGHT_PARTS, OVERNIGHT_SCHEMA, OVERNIGHT_WHEN, type OvernightLine, type OvernightReadiness } from "../src/api-types.ts";
import {
  OVERNIGHT_UNREAD,
  type OvernightPanel,
  overnightFailure,
  overnightNote,
  overnightRead,
  overnightRows,
  overnightShown,
  overnightTold,
  overnightVerdict,
} from "../web/src/team-overnight-view.ts";
import type { TeamPageData } from "../web/src/team-contract.ts";
import { teamSample } from "../web/src/team-sample.ts";

const AT = Date.UTC(2026, 11, 29, 22, 0, 0);
const line = (when: OvernightLine["when"], id: string, more: Partial<OvernightLine> = {}): OvernightLine => ({
  id,
  part: "run",
  when,
  says: `${id} is so.`,
  can: when === "holds" ? "" : `Do something about ${id}.`,
  leader: false,
  ...more,
});
const check = (lines: OvernightLine[], goesOn: OvernightReadiness["goesOn"]): OvernightReadiness => ({
  schema: OVERNIGHT_SCHEMA,
  run: "r",
  at: AT,
  window: AT + 3_600_000,
  open: 2,
  goesOn,
  first: lines[0] ?? null,
  lines,
  note: "n",
});
const name = (session: string) => `<${session}>`;
const time = (at: number) => new Date(at).toISOString().slice(11, 16);

test("Unattended check on the page: what stops the run now, what comes at a time and what isn't known stay in view, in the engine's order", () => {
  const rows = overnightRows(
    check(
      [
        line("now", "run-paused"),
        line("now", "leader-gone", { part: "leading", session: "a:lead" }),
        line("at", "policy-ends", { part: "policy", at: AT + 3_600_000, keys: ["a", "b"] }),
        line("if", "workers-off", { part: "tasks" }),
        line("unknown", "session-unknown", { part: "sessions", session: "a:work", keys: ["a"] }),
        line("holds", "succession-ready", { part: "leading", session: "a:standby" }),
      ],
      "no",
    ),
    name,
    time,
  );
  assert.deepEqual(
    rows.critical.map((r) => [r.tone, r.label, r.value]),
    [
      ["danger", "Run", "Now"],
      ["danger", "Leader · <a:lead>", "Now"],
      ["info", "Policy · a, b", "At 23:00"],
      ["warning", "Session · a · <a:work>", "Not known"],
    ],
  );
  assert.deepEqual(
    [rows.later.map((r) => [r.tone, r.label, r.value]), rows.fine.map((r) => [r.tone, r.label, r.value])],
    [[["warning", "Tasks", "If it happens"]], [["neutral", "Leader · <a:standby>", "Fine"]]],
  );
  // Each note is the engine's sentence with what the owner can do, and nothing else.
  assert.equal(rows.critical[0]!.note, "run-paused is so. Do something about run-paused.");
  assert.equal(rows.fine[0]!.note, "succession-ready is so.");
  // A cause the engine says in the report's words ends without a full stop: the two sentences still read as two.
  const listed = line("now", "task-waits", { part: "tasks", keys: ["a"], says: 'a "Write it": task edited', can: "Decide it on the task's card." });
  assert.equal(overnightRows(check([listed], "no"), name, time).critical[0]!.note, 'a "Write it": task edited. Decide it on the task\'s card.');
  assert.equal(overnightNote("Is it so?", "Look."), "Is it so? Look.");
  assert.equal(overnightNote("It holds", ""), "It holds");
  // Every line is shown once, and two lines of one cause have keys of their own.
  const all = [...rows.critical, ...rows.later, ...rows.fine];
  assert.equal(all.length, 6);
  const twice = overnightRows(check([line("now", "task-waits"), line("now", "task-waits")], "no"), name, time).critical.map((r) => r.key);
  assert.equal(new Set(twice).size, 2);
});

test("Unattended check on the page: the state is said in words, and every time and part the engine has is one the page can say", () => {
  assert.deepEqual(
    (["no", "unknown", "yes"] as const).map((g) => overnightVerdict(check([], g))),
    [
      { tone: "danger", text: "Stops now" },
      { tone: "warning", text: "Not all known" },
      { tone: "success", text: "Nothing stops it now" },
    ],
  );
  for (const when of OVERNIGHT_WHEN)
    for (const part of OVERNIGHT_PARTS) {
      const rows = overnightRows(check([line(when, "x", { part, ...(when === "at" && { at: AT }) })], "yes"), name, time);
      const [row] = [...rows.critical, ...rows.later, ...rows.fine];
      assert.ok(row && row.label.length > 2 && row.value.length > 2 && !/undefined/.test(`${row.label}${row.value}`), `${when} ${part}`);
    }
  // A session the reader isn't told of comes without a name, and the line is there all the same.
  assert.equal(overnightRows(check([line("now", "leader-gone", { part: "leading" })], "no"), name, time).critical[0]!.label, "Leader");
});

test("Unattended check on the page: after a read that failed, an earlier answer is said as what was read at its time, never as the state of now", () => {
  const says = (panel: OvernightPanel) => overnightShown(panel, time);
  const fine = check([], "yes");
  let panel = overnightRead(OVERNIGHT_UNREAD, { type: "asked" });
  assert.deepEqual(says(panel), { meta: "Checking", badge: null, at: null, kept: null });
  panel = overnightRead(panel, { type: "answered", check: fine });
  assert.deepEqual(
    [panel.stale, says(panel)],
    [false, { meta: "Nothing stops it now", badge: { tone: "success", text: "Nothing stops it now at 22:00" }, at: "Read at 22:00.", kept: null }],
    "when it was read is said while the section is closed, and its badge isn't in view",
  );

  // "Check again" fails. The answer is kept, and neither the title, which is all that is in view while the section
  // is closed, nor the state beside the button says "nothing stops it now" as of this moment.
  panel = overnightRead(overnightRead(panel, { type: "asked" }), { type: "failed", message: "Failed to fetch" });
  const failed = says(panel);
  assert.deepEqual([panel.check, panel.error, panel.stale, panel.reading], [fine, "Failed to fetch", true, false]);
  assert.equal(failed.meta, "Couldn't be read");
  assert.deepEqual(failed.badge, { tone: "neutral", text: "Read at 22:00: Nothing stops it now" });
  assert.match(failed.kept ?? "", /read at 22:00.*may no longer be so/);
  // Asked again: still nothing is said of now, and the earlier reading keeps its time until an answer comes.
  panel = overnightRead(panel, { type: "asked" });
  assert.deepEqual([says(panel).meta, says(panel).badge?.tone, says(panel).kept !== null, panel.error], ["Checking", "neutral", true, "Failed to fetch"]);
  panel = overnightRead(panel, { type: "failed", message: "Failed to fetch" });
  assert.deepEqual([says(panel).meta, panel.stale], ["Couldn't be read", true]);
  // An answer comes: it is the reading of now, whatever it says.
  const stops = check([line("now", "run-paused")], "no");
  panel = overnightRead(overnightRead(panel, { type: "asked" }), { type: "answered", check: stops });
  assert.deepEqual(
    [panel.stale, panel.error, says(panel)],
    [false, "", { meta: "Stops now", badge: { tone: "danger", text: "Stops now at 22:00" }, at: "Read at 22:00.", kept: null }],
  );
  // An earlier "stops now" is no more the state of now than an earlier "nothing stops it".
  panel = overnightRead(panel, { type: "failed", message: "no" });
  assert.deepEqual([says(panel).meta, says(panel).badge], ["Couldn't be read", { tone: "neutral", text: "Read at 22:00: Stops now" }]);

  // Nor do its lines say "Now" or wear a state's colour: a time that was read stays the time it was.
  const kept = check([line("now", "run-paused"), line("at", "policy-ends", { at: AT + 3_600_000 }), line("unknown", "session-unknown"), line("if", "x")], "no");
  const earlier = overnightRows(kept, name, time, true);
  assert.deepEqual(
    [...earlier.critical, ...earlier.later].map((r) => [r.tone, r.value]),
    [
      ["neutral", "When read"],
      ["neutral", "At 23:00"],
      ["neutral", "Not known"],
      ["neutral", "If it happens"],
    ],
  );

  // A read that failed with nothing read before: not checked, and nothing kept. Another run's answer is never taken.
  panel = overnightRead(overnightRead(OVERNIGHT_UNREAD, { type: "asked" }), { type: "failed", message: "no" });
  assert.deepEqual([panel.stale, panel.error, says(panel)], [false, "no", { meta: "Not checked", badge: null, at: null, kept: null }]);
  panel = overnightRead(overnightRead(OVERNIGHT_UNREAD, { type: "asked" }), { type: "dropped" });
  assert.deepEqual([panel, says(panel).meta], [OVERNIGHT_UNREAD, "Not checked"]);

  // The panel shows only what these say: its title, its badge and the sentence over the lines that are kept.
  const source = readFileSync(new URL("../web/src/TeamOvernight.tsx", import.meta.url), "utf8");
  assert.match(source, /meta=\{told\.meta\}/);
  // A failed read is one notice outside the section, so it is in view while that is closed, with what tries again in it.
  const notice = source.slice(source.indexOf("</Disclosure>\n      {/*"));
  assert.equal(source.match(/<Notice\b/g)?.length, 1);
  assert.match(notice, /\{error && \(\s*<Notice\s+tone="danger"\s+title=\{reading \? "Checking again" : "This check couldn't be read"\}/);
  assert.match(notice, /onClick=\{\(\) => read\(\)\}>\s*Try again/);
  assert.match(notice, /\{\[error, told\.kept\]\.filter\(Boolean\)\.join\(" "\)\}/);
  assert.match(source, /overnightRows\(check, nameOf, clock, panel\.stale\)/);
  // What the browser says of a request nothing answered is no sentence for the owner. The engine's refusal is.
  assert.equal(overnightFailure(new TypeError("Failed to fetch")), "Agent Connector didn't answer.");
  assert.equal(overnightFailure(new Error("There's no such run.")), "There's no such run.");
  assert.equal(overnightFailure(new Error("")), "The check couldn't be read.");
  assert.ok(!/overnightVerdict|setCheck|setError/.test(source), "no state of its own beside the one the view decides");
});

test("Unattended check on the page: the panel is made of the shared components, reads through the one client call and writes nothing", () => {
  const panel = readFileSync(new URL("../web/src/TeamOvernight.tsx", import.meta.url), "utf8");
  assert.ok(!/<(button|input|select|textarea|table)\b/.test(panel), "no element of its own where a shared component exists");
  assert.deepEqual(panel.match(/className=\S+/g), ['className="ui-stack"'], "no class of its own: only the shared layout");
  assert.ok(!/var\(--/.test(panel), "no custom property of its own");
  assert.deepEqual(panel.match(/\bapi\.\w+\(/g), ["api.teamOvernight("]);
  assert.match(panel, /from "\.\/ui\/index\.ts"/);
  const client = readFileSync(new URL("../web/src/api.ts", import.meta.url), "utf8");
  assert.match(
    client,
    /teamOvernight: \(run: string\) =>\s+bounded\(\(signal\) => get<[^>]+OvernightReadiness>\(`\/api\/v1\/working-state\/overnight\?run=/,
    "and isn't waited for forever",
  );
});

test("Unattended check on the page: it is read again when something it goes by changes, and by itself while it is open and the run goes on", () => {
  const data = teamSample("run");
  const before = overnightTold(data);
  const after = (change: Partial<TeamPageData>) => overnightTold({ ...data, ...change });
  const run = data.run!;
  assert.equal(after({}), before, "the same is the same");
  assert.equal(after({ run: { ...run, turnsUsed: run.turnsUsed + 1 } }), before, "a turn alone isn't read for");
  const [first, ...others] = data.sessions;
  for (const [what, change] of Object.entries({
    "the run is paused": { run: { ...run, state: "paused" } },
    "the limit is reached": { run: { ...run, turnsUsed: run.turnLimit } },
    "everything is paused": { pausedAll: true },
    "messaging is turned off": { messaging: false },
    "nobody leads": { leader: null },
    "a session closes": { sessions: [{ ...first!, open: !first!.open }, ...others] },
    "a task moves on": { tasks: data.tasks.map((t, i) => (i ? t : { ...t, column: "done" as const, holder: null })) },
    "a prompt opens": { permissions: [{ id: "p", session: first!.session, kind: "permission", title: "Bash" }] },
    "the policy is withdrawn": { run: { ...run, autonomy: { why: "withdrawn", revision: 2, until: AT, actsUsed: 0, actsMax: 1 } } },
  } satisfies Record<string, Partial<TeamPageData>>))
    assert.notEqual(after(change as Partial<TeamPageData>), before, what);
  const panel = readFileSync(new URL("../web/src/TeamOvernight.tsx", import.meta.url), "utf8");
  assert.match(panel, /\}, \[run, data\]\);/);
  assert.match(panel, /if \(!open \|\| !running\) return;\s+const timer = setInterval\(\(\) => void latest\.current\(false\), REREAD\);/);
  assert.match(panel, /const REREAD = 30_000;/);
  // A read by itself never makes the owner's button busy, and gives way to the one they asked for.
  assert.match(panel, /if \(!own && reading\) return;/);
  assert.match(panel, /if \(own\) after\(\{ type: "asked" \}\);/);
  const page = readFileSync(new URL("../web/src/TeamPage.tsx", import.meta.url), "utf8");
  assert.match(page, /running=\{data\.run\.state === "running" && !data\.pausedAll\}\s+told=\{overnightTold\(data\)\}/);
});
