// What the owner allows a run that is left alone, and what it says back (docs/team-autonomy.md, docs/team-recovery.md,
// docs/development-coordination.md). Run with capture.mjs --only room --room unattended. Everything in it is synthetic.
//
// The run's policy and a worker's delegation are the private engine's own: what is ticked here with the keyboard is
// saved there, and read back in what the page then says. This world has no branches and no provider that stops a
// session, so for those two the page's read is answered with made-up data; the states of a task are the page's samples.
const AUTONOMY = "/api/v1/working-state/autonomy";
const DEVELOPMENT = "/api/v1/development";
const WORKSTREAM = "Checkout";
const SIDE = ".team-side";

module.exports = async (tools) => {
  const { ask, open, room, run, wait, focused, check, tap, insert, pressable, click, type, button, field, says, row, radio, sleep } = tools;
  const pictured = require("./pictured.cjs")(tools, { room: "unattended", heard: () => ["lead", "mobile", "docs", "auth", "second"], narrow: 480, zooms: [1.5] });

  const details = (text, inside = SIDE) => `[...document.querySelectorAll(${JSON.stringify(`${inside} details`)})].find((d) => d.querySelector(":scope > summary")?.textContent.includes(${JSON.stringify(text)}))`;
  const shown = async (code, what) => {
    await wait(code, what);
    if (!(await run(`${code}.open`))) await click(`${code}.querySelector(":scope > summary")`, what);
    await wait(`${code}.open`, `${what}, open`);
  };
  const box = (label) => `[...document.querySelectorAll(${JSON.stringify(`${SIDE} label.ui-checkbox`)})].find((l) => l.querySelector(":scope > span")?.firstChild?.textContent.trim() === ${JSON.stringify(label)})?.querySelector("input")`;
  const number = (label) => field(label, SIDE);
  /** What has the focus, by its label. */
  const hasFocus = () => run(`(() => { const el = document.activeElement; const l = el?.labels?.[0]; return l ? (l.querySelector(":scope > span")?.firstChild?.textContent ?? l.textContent).trim() : String(el?.tagName); })()`);
  /** A control says what it is for to a screen reader: its label is its own, and its help is tied to it. */
  const told = async (code, name, help) => {
    const said = await run(`(() => { const el = ${code}; if (!el) return null; const by = (el.getAttribute("aria-describedby") ?? "").split(" ").map((id) => document.getElementById(id)?.textContent ?? "").join(" ");
      return { name: [...el.labels].map((l) => l.textContent).join(" "), by: by + " " + [...el.labels].map((l) => l.textContent).join(" ") }; })()`);
    check(said?.name.includes(name) && said.by.includes(help), `"${name}" isn't tied to its label or its help: ${JSON.stringify(said)}`);
  };
  /** Reached with Tab from the control before it, and turned with Space both ways. */
  const byKeyboard = async (before, label) => {
    await run(`${before}.scrollIntoView({ block: "center" }); ${before}.focus(); void 0`);
    await tap("Tab");
    check((await hasFocus()) === label, `Tab before "${label}" leads to "${await hasFocus()}"`);
    const was = await run(`${box(label)}.checked`);
    await tap("Space", " ");
    check((await run(`${box(label)}.checked`)) === !was, `Space didn't turn "${label}"`);
    await tap("Space", " ");
    check((await run(`${box(label)}.checked`)) === was, `Space didn't turn "${label}" back`);
    await tap("Space", " ");
    check(await pressable(`${box(label)}.closest("label")`), `"${label}" can't be pressed where it is drawn`);
  };
  /** The page's read of an address is answered with this, until the page is loaded again. */
  const answered = (path, code) =>
    run(`(() => { const real = window.fetch; window.fetch = async (input, init) => { const at = new URL(String(input?.url ?? input), location.href); if (at.pathname !== ${JSON.stringify(path)} || (init?.method ?? "GET") !== "GET") return real(input, init);
      const made = ${code}; return Response.json(await made(() => real(input, init).then((r) => r.json()))); }; })()`);

  await open({ web: "this" });
  const streams = await ask({ step: "coordinator-begin" });
  const second = await ask({ step: "session-joins", player: "second", agent: "claude", title: "Second reviewer", stream: streams[0] });
  const keys = await ask({ step: "autonomy-keys" });
  const { run: RUN } = await ask({ step: "workstream-work", stream: streams[0], reviewer: second, tasks: [["taxes", "Verify the tax tables", "docs"], ["notes", "Write the release notes", "docs", { dependencies: ["taxes"] }]] });
  for (const by of ["auth", "docs", "second"]) await ask({ step: "autonomy-reports", by });
  await ask({ step: "offers-designated" });
  const view = () => ask({ step: "autonomy-view", run: RUN });
  const enter = async () => {
    await room();
    // The room can still be putting itself together when the row is first there: one press then goes nowhere.
    for (let tries = 0; tries < 10 && !(await run(says(WORKSTREAM, ".team-main h1"))); tries++) {
      await click(row(WORKSTREAM));
      await sleep(400);
    }
    await wait(says(WORKSTREAM, ".team-main h1"), "the workstream");
  };
  await enter();
  await focused();

  // ---- the policy: a stopped session replaced, an arbiter woken ----
  const SECTION = details("Without asking");
  const said = (text) => `Boolean(${SECTION}?.textContent.includes(${JSON.stringify(text)}))`;
  const press = (text) => `[...(${SECTION}?.querySelectorAll("button") ?? [])].find((b) => b.textContent.trim() === ${JSON.stringify(text)})`;
  const STOPPED = "Also replace a worker or leader that has stopped";
  const ROUNDS = "Let the leader manage review rounds";
  const HOLD = "Hold a task after";
  const ARBITER = "Wake an arbiter the leader asks";
  const MOST = "Wake arbiters, at most";
  await shown(SECTION, "Without asking");
  await shown(details("Allow for a night"), "the form");
  await wait(box(STOPPED), "the new terms");
  check((await run(`${box(STOPPED)}.checked`)) === false, `"${STOPPED}" is ticked before the owner ticked it`);
  check(!(await run(`Boolean(${box(ARBITER)})`)), "Waking an arbiter is offered before the leader manages review rounds");
  await told(box(STOPPED), STOPPED, "Only sessions you allowed above take its place");
  // The boxes before it can differ: what the keyboard is on before it is asked of the page.
  const before = `(() => { const all = [...${SECTION}.querySelectorAll("input:not([disabled]), select, textarea, button:not([disabled])")]; return all[all.indexOf(${box(STOPPED)}) - 1]; })()`;
  await byKeyboard(before, STOPPED);
  await tap("Tab");
  check((await hasFocus()) === ROUNDS, "Tab from the box for a stopped session");
  await tap("Space", " ");
  await wait(box(ARBITER), "waking an arbiter, once the leader manages rounds");
  await told(box(ARBITER), ARBITER, "Each wake-up uses one of this run's turns.");
  await byKeyboard(number(HOLD), ARBITER);
  await wait(number(MOST), "the number of wake-ups");
  await told(number(MOST), MOST, "One that never arrived isn't counted");
  check((await run(`${number(MOST)}.value`)) === "3", "The number of wake-ups doesn't begin at the engine's own");
  await tap("Tab");
  check((await hasFocus()) === MOST, "Tab from the box for an arbiter");
  await run(`document.activeElement.select(); void 0`);
  await insert("21");
  await wait(said("Allow 1 to 20 wake-ups of an arbiter."), "what is wrong with the number");
  check(await run(`${press("Allow")}.disabled`), "A number the engine refuses can be saved");
  check(await run(`(() => { const el = ${number(MOST)}; return el.getAttribute("aria-invalid") === "true" && el.getAttribute("aria-describedby").split(" ").some((id) => document.getElementById(id)?.textContent.includes("Allow 1 to 20 wake-ups of an arbiter.")); })()`), "What is wrong with the number isn't said at its own field");
  await pictured("arbiter-refused", box(ARBITER), { block: "center", zoomed: false });
  await run(`${number(MOST)}.focus(); ${number(MOST)}.select(); void 0`);
  await insert("2");
  await pictured("stopped-term", box(STOPPED), { block: "center" });
  await pictured("arbiter-term", box(ARBITER), { block: "center" });
  // A session that may take a worker's place: without one the page says that nobody does.
  await click(box("Codex · Mobile"), "a session to stand in for a worker");
  check((await view()).policy === null, "A policy was written before the owner pressed Allow");
  await click(press("Allow"), "Allow");
  await wait(said("Allowed until"), "what the owner allowed");
  const policy = (await view()).policy;
  check(policy.replaceStopped === true && policy.arbiterWakes === 2, `The engine holds ${JSON.stringify([policy.replaceStopped, policy.arbiterWakes])}`);
  const WOKEN = "An arbiter the leader asks is woken for it: at most 2 times, each for one of this run's turns.";
  const line = (text) => `[...(${SECTION}?.querySelectorAll("p") ?? [])].find((p) => p.textContent.trim().startsWith(${JSON.stringify(text)}))`;
  await wait(line(WOKEN), "that an arbiter is woken");
  await wait(line("A worker or leader that is there but has stopped counts as gone"), "that a stopped session is replaced");
  await pictured("allowed", line(WOKEN), { block: "center" });

  // ---- a leader its provider stopped: made up, since no provider stops a session of this world ----
  await answered(AUTONOMY, `async (real) => ({ ...(await real()), handoff: { leader: ${JSON.stringify(keys.auth)}, stopped: true, since: Date.now() - 25 * 60_000, readAt: Date.now(), state: "grace", passedOver: [], fresh: "not-authorized" } })`);
  await click(press("Refresh"), "Refresh");
  await wait(said("leads and has stopped since"), "a leader that has stopped");
  await pictured("leader-stopped", `[...${SECTION}.querySelectorAll("*")].filter((e) => e.textContent.includes("leads and has stopped since")).at(-1)`, { block: "center", zoomed: false });

  // ---- a delegation that goes on with the next leader ----
  await enter();
  const WORKERS = details("Worker delegation");
  const CONTINUES = "Whoever this run’s own policy makes its leader may go on with this delegation";
  const grant = async (tick) => {
    await type(field("Approved task", SIDE), await run(`[...${field("Approved task", SIDE)}.options].find((o) => o.textContent.includes("Verify the tax tables")).value`), "the task");
    await wait(box(CONTINUES), "the delegation's form");
    for (const l of await run(`[...${WORKERS}.querySelectorAll("label.ui-checkbox")].map((l, i) => (l.textContent.startsWith("Allow replacing") ? i : -1)).filter((i) => i >= 0)`)) await click(`${WORKERS}.querySelectorAll("label.ui-checkbox")[${l}].querySelector("input")`);
    await click(`[...${WORKERS}.querySelectorAll("label.ui-checkbox")].find((l) => l.textContent.startsWith("Offer to"))?.querySelector("input")`, "a session to offer it to");
    if (tick) await tick();
    await click(button("Authorize this task", SIDE), "Authorize this task");
    await wait(button("Revoke delegation", SIDE), "the delegation");
  };
  await shown(WORKERS, "Worker delegation");
  await wait(field("Approved task", SIDE), "the approved tasks");
  await grant(async () => {
    check((await run(`${box(CONTINUES)}.checked`)) === false, "A delegation outlives its leader before the owner said so");
    await told(box(CONTINUES), CONTINUES, "with the same limits and end");
    await byKeyboard(field("Delegation duration", SIDE), CONTINUES);
    await pictured("delegation-term", box(CONTINUES), { block: "center" });
  });
  const GOES_ON = "Goes on with whoever this run’s own policy makes its leader.";
  check(await run(`Boolean(${WORKERS}?.textContent.includes(${JSON.stringify(GOES_ON)}))`), "The delegation doesn't say that it goes on with the next leader");
  await pictured("delegation-goes-on", button("Revoke delegation", SIDE), { block: "center", zoomed: false });
  await click(button("Revoke delegation", SIDE), "Revoke delegation");
  await wait(`!${button("Revoke delegation", SIDE)}`, "the delegation revoked");
  await grant();
  check(await run(`Boolean(${WORKERS}?.textContent.includes("Ends if another session takes over as the run’s leader."))`), "The delegation doesn't say that it ends with its leader");
  await pictured("delegation-ends", button("Revoke delegation", SIDE), { block: "center", zoomed: false });

  // ---- branches, checks and an integration: made up, since this world has no repository ----
  await enter();
  await answered(DEVELOPMENT, `async () => (${made})(${JSON.stringify(keys)}, Date.now())`);
  await ask({ step: "task-added", key: "news", title: "Read the branch news" });
  const DEV = `document.querySelector(${JSON.stringify(`${SIDE} .dev-overview`)})`;
  await wait(`${DEV}?.textContent.includes("may not have arrived")`, "the branches' overview");
  for (const text of ["No check result", "2 finished branches", "News", "2 may not have arrived"]) check(await run(`${DEV}.textContent.includes(${JSON.stringify(text)})`), `The overview doesn't say "${text}"`);
  await pictured("branches-overview", DEV, { block: "center" });
  await click(`[...${DEV}.querySelectorAll("button")].find((b) => b.textContent.trim() === "Open development…")`, "Open development");
  await wait(`document.querySelector("dialog[open] .dev-panel")`, "the branches");
  const PANEL = `document.querySelector("dialog[open] .dev-panel")`;
  const notice = (title) => `[...${PANEL}.querySelectorAll(".ui-notice")].find((n) => n.textContent.includes(${JSON.stringify(title)}))`;
  for (const text of [
    "feature/tax-tables: finished",
    "and no check has run.",
    "nobody could read its checks.",
    "holds its task now",
    "Integration that was cut short: feature/tax-tables and feature/help",
    "No change of the branch corrects this. It waits for you or the leader.",
  ])
    check(await run(`${PANEL}.textContent.includes(${JSON.stringify(text)})`), `The branches don't say "${text}"`);
  await pictured("news", notice("News that may not have arrived"), { dialog: true });
  await pictured("silent", notice("Finished work without a check result"), { dialog: true });
  await pictured("needs-decision", `[...${PANEL}.querySelectorAll(".dev-advice")].find((p) => p.textContent.includes("No change of the branch"))`, { dialog: true, zoomed: false });
  await pictured("passed-on", `[...${PANEL}.querySelectorAll("*")].filter((e) => e.textContent.includes("holds its task now")).at(-1)`, { dialog: true });
  await click(`[...${PANEL}.querySelectorAll("[role=radio]")].find((b) => b.textContent === "Integration")`, "Integration");
  await wait(`${PANEL}.textContent.includes("Interrupted")`, "the integration that was cut short");
  check(await run(`${PANEL}.textContent.includes("Not reached") && !${PANEL}.textContent.includes("Next")`), "A branch the integration never came to isn't said to be one it didn't reach");
  await pictured("integration-cut-short", `[...${PANEL}.querySelectorAll(".ui-badge")].find((b) => b.textContent.includes("Interrupted"))`, { dialog: true });

  // ---- a turn that may be stuck, and tasks that wait for each other: the page's samples ----
  const NEEDS = `[...document.querySelectorAll(${JSON.stringify(`${SIDE} h2`)})].find((h) => h.textContent.startsWith("Needs you"))`;
  for (const [state, header, card] of [
    ["turn-stuck", "May be working", "Its turn may be stuck"],
    ["circle", "Waits for an agent", "Its leader is asked first."],
  ]) {
    await room(`&team-sample=${state}`);
    await wait(says(card), `${state}: what the page says of the task`);
    check(await run(says(header)), `${state}: the page doesn't say "${header}"`);
    await pictured(`${state}-needs`, NEEDS, { block: "start" });
    await click(radio("What to show", "Tasks and rubrics"), "Tasks");
    await sleep(300);
    await pictured(`${state}-task`, `[...document.querySelectorAll(".team-main *")].filter((e) => e.textContent.includes("Fix the reset email bug")).at(-1)`, { side: false, block: "center", zoomed: false });
  }
};

/** What the engine would answer of a project's branches. Every name and number is invented. Run in the page. */
const made = (keys, now) => {
  const ago = (minutes) => now - minutes * 60_000;
  const commit = (c) => c.repeat(40);
  const branch = (id, ref, c, more) => ({
    ...{ id, ref, checkout: null, session: null, source: "registered", task: null, passedTo: null, pull: null, needs: [], state: "active", commit: commit(c), tree: commit(c), base: commit("0"), files: 3 },
    ...{ uncommitted: null, committedAt: ago(95), changedAt: ago(90), ci: null, startsFrom: null, ...more },
  });
  const input = (ref, c, outcome) => ({ ref, commit: commit(c), complete: true, why: "Its work is finished.", outcome, conflicts: [], against: null, resolution: null });
  return {
    canChange: true,
    settings: { project: "my-app", revision: 3, mode: "coordinate", target: null, wake: true, github: true, reruns: 1, corrections: 2, setup: null, checks: [{ id: "tests", label: "Tests", command: "npm", args: ["test"] }] },
    target: { ref: "origin/main", commit: commit("0") },
    lookedAt: ago(1),
    trouble: null,
    leftOut: 0,
    branches: [
      branch("b1", "feature/tax-tables", "a", { session: keys.docs, passedTo: keys.mobile, state: "complete" }),
      branch("b2", "feature/help", "b", { session: keys.auth, state: "complete" }),
      branch("b3", "feature/signup", "c", { session: keys.lead, ci: { state: "failed", commit: commit("c"), passed: 6, failed: 1, pending: 0, excused: 0, url: null } }),
    ],
    overlaps: [],
    failures: [
      {
        ...{ id: "f1", branch: "b3", commit: commit("c"), check: "Windows tests", step: "Set up job", class: "infrastructure", why: "The runner stopped before a test ran." },
        ...{ evidence: [], url: null, attempt: 2, corrections: 0, state: "escalated", at: ago(40) },
      },
    ],
    silent: [
      { branch: "b1", ref: "feature/tax-tables", commit: commit("a"), task: null, since: ago(90), running: 0, why: null },
      { branch: "b2", ref: "feature/help", commit: commit("b"), task: null, since: ago(75), running: 0, why: "GitHub asked for a sign-in." },
    ],
    integrations: [
      {
        ...{ id: "i1", state: "interrupted", stale: null, target: { ref: "origin/main", commit: commit("0") }, commit: null, tree: null, results: [], failures: [], by: keys.lead, at: ago(30), endedAt: ago(28) },
        inputs: [input("feature/tax-tables", "a", "merged"), input("feature/help", "b", "pending")],
      },
    ],
    resolutions: [],
    unheard: [
      { id: "n1", kind: "integration-interrupted", session: keys.lead, branches: ["feature/tax-tables", "feature/help"], at: ago(27) },
      { id: "n2", kind: "ci-silent", session: keys.mobile, branches: ["feature/tax-tables"], at: ago(20) },
    ],
  };
};
