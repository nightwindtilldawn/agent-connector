// A task's review rounds, in the Team room (docs/team-review-rounds.md, docs/team-headless-sessions.md). Run with
// capture.mjs --only room --room rounds. Every request goes to the private, synthetic engine: a run of the whole
// project whose policy lets its leader manage review rounds, a plan of two tasks, a worker for each, a reviewer, a
// second reviewer with a long name, and a session the owner made an arbiter.
//
// It follows one task through rounds with and without measurable progress, the hold after two without, the leader's
// request to the arbiter, the ruling and the approval after it; and another whose reviewer session was taken up again
// for a round, and then replaced with the engine's reason. Each verdict is given through the agent tools, the leader
// and the arbiter act through `team_run`, and the page is read after each: the list in the task's row, oldest first.
//
// What the engine records when it takes a reviewer's headless session up again is written as the engine writes it
// (test/team-page-world.ts, `reviewerRound`): no agent of this world has headless sessions.
//
// With `pictures` (capture.mjs --pictures) it takes its pictures of any build of the page, an earlier one too, and
// checks nothing that an earlier build doesn't have.
module.exports = async (tools) => {
  const { ask, open, room, run, wait, focused, check, tap, click, radio, sleep, pictures } = tools;
  const FORM = "Shorten the sign-in form";
  const RESET = "Fix the reset email bug";
  const REVIEWS = "Claude Code · Docs and reviews";
  const LONG = "Review the changes to the login screen and verify the mobile regression tests";

  /** A task's row among the run's tasks, by its title. */
  const task = (title) => `[...document.querySelectorAll(".team-tasks .team-task")].find((d) => d.querySelector(".team-task-title")?.textContent.trim() === ${JSON.stringify(title)})`;
  const head = (title) => `${task(title)}?.querySelector(":scope > summary")`;
  const badge = (title) => run(`${task(title)}?.querySelector(".team-task-summary .ui-badge")?.textContent.trim() ?? null`);
  /** The rounds the row lists: what each is of, what it says, the sentence under it, and its dot. */
  const rounds = (title) =>
    run(`[...(${task(title)}?.querySelectorAll(":scope > .ui-disclosure-body > .ui-status-list > li") ?? [])].map((li) => [li.querySelector(".ui-status-label")?.textContent.trim(), li.querySelector(".ui-status-value")?.textContent.trim(), li.querySelector(".ui-status-note")?.textContent.trim() ?? null, [...(li.querySelector(".ui-dot")?.classList ?? [])].find((c) => c.startsWith("ui-dot--"))?.slice(8) ?? "neutral"])`);
  const same = (a, b, what) => check(JSON.stringify(a) === JSON.stringify(b), `${what}: ${JSON.stringify(a)}, not ${JSON.stringify(b)}`);
  const pictured = require("./pictured.cjs")(tools, { room: "rounds", heard: () => ["lead", "auth", "mobile", "docs", "second", "referee"] });
  /** The task's row, open, with its top where the picture begins. */
  const shown = async (label, title) => {
    await wait(task(title), `the task ${title}`);
    if (!(await run(`${task(title)}.open`))) await click(head(title), title);
    await sleep(200);
    await pictured(label, task(title), { side: false });
  };
  /** The row's list of rounds where the picture begins: in a narrow or enlarged window the row's first lines leave little room for it. */
  const list = (label, title) => pictured(label, `${task(title)}?.querySelector(":scope > .ui-disclosure-body > .ui-status-list")`, { side: false });
  /** Until the row lists this many rounds: the page reads the engine again by itself. */
  const listed = (title, n) => (pictures ? sleep(900) : wait(`${task(title)}?.querySelectorAll(":scope > .ui-disclosure-body > .ui-status-list > li").length === ${n}`, `${n} rounds listed for ${title}`));
  const tests = (...refs) => refs.map((ref) => ({ label: ref.endsWith(".png") ? "Screenshot" : "Tests", ref }));

  await open({ web: "this" });
  const { run: RUN, leader, claims } = await ask({ step: "rounds-begin", rounds: 2 });
  const second = await ask({ step: "session-joins", player: "second", agent: "claude", title: LONG });
  const arbiter = await ask({ step: "session-joins", player: "referee", agent: "claude", title: "Arbiter", role: "arbiter" });
  const keys = await ask({ step: "autonomy-keys" });
  await room();
  await click(radio("What to show", "Tasks and rubrics"), "Tasks and rubrics");
  await wait(`document.querySelector(".team-tasks")`, "the tasks");
  await wait(task(FORM), "the run's first task");

  // ---- one round: nothing to compare, so nothing is listed ----
  const round = (more) => ask({ step: "rounds-round", key: "form", worker: "auth", claim: claims.form, by: "docs", verdict: "changes-requested", finding: { criterion: 0, text: "The form still asks for the name." }, ...more });
  const first = await round({ says: "The form asks for two things now.", evidence: tests("form.test.ts"), summary: "Not yet: the name is still asked for." });
  same(first.rounds, ["changes-requested first"], "The task's rounds after its first verdict, as the engine tells them");
  if (!pictures) {
    await wait(`${task(FORM)}?.querySelector(".team-task-summary .ui-badge")?.textContent.trim() === "Changes requested"`, "the first change request, in the task's row");
    same(await rounds(FORM), [], "The rounds listed after one round");
  }
  await shown("one", FORM);

  // ---- a second round by the same reviewer session: both are listed, oldest first ----
  const next = await round({ says: "The name field is gone.", evidence: tests("form.test.ts", "form-after.png"), summary: "The screenshot is of another page." });
  same(next.rounds, ["changes-requested first", "changes-requested same"], "The task's rounds after its second verdict");
  same(next.listed, null, "A second change request in a row that made progress, under a leader that manages rounds");
  await listed(FORM, 2);
  if (!pictures) {
    same(
      await rounds(FORM),
      [
        [`Round 1 · ${REVIEWS}`, "Asked for changes · first review", null, "neutral"],
        [`Round 2 · ${REVIEWS}`, "Asked for changes · same reviewer session", null, "neutral"],
      ],
      "The rounds listed after two rounds",
    );
    // The owner isn't asked: the leader manages the rounds, and nothing waits.
    check(!(await badge(FORM)).startsWith("Held"), "A task whose round made progress is shown as held");
    // The row opens and shuts with the keyboard.
    await focused();
    await run(`${head(FORM)}.focus(); void 0`);
    check(await run(`${head(FORM)}.matches(":focus-visible")`), "The keyboard's focus on the row's heading isn't one the page draws");
    await tap("Enter", "\r");
    await wait(`!${task(FORM)}.open`, "the row shut by Enter on its heading");
    await tap("Enter", "\r");
    await wait(`${task(FORM)}.open`, "the row opened again by Enter on its heading");
  }
  // With the keyboard's focus still on the row's heading: the ring the page draws for it is in these pictures.
  await shown("two", FORM);
  await run(`document.activeElement?.blur(); void 0`);

  // ---- two rounds in a row without progress: the task is held for the leader ----
  await round({ says: "The name field is gone, as I said.", evidence: tests("form.test.ts", "form-after.png"), summary: "Nothing new was shown." });
  const held = await round({ says: "The same again.", evidence: tests("form.test.ts", "form-after.png"), summary: "Nothing new was shown, again." });
  same(held.listed, { reason: "no-progress", last: "with-leader" }, "The task after two rounds in a row without progress");
  same(held.needsOwner, [], "A task held for its leader is marked as the owner's");
  await listed(FORM, 4);
  if (!pictures) {
    await wait(`${task(FORM)}?.querySelector(".team-task-summary .ui-badge")?.textContent.trim() === "Held for its leader"`, "the hold, on the task's row, with whose step it is");
    // It isn't the owner's yet: nothing of it is among what the owner decides.
    check(!(await run(`${task(FORM)}.textContent.includes("Yours to decide")`)), "A task held for its leader is said to be the owner's to decide");
    same((await rounds(FORM)).map((r) => r[1]), ["Asked for changes · first review", ...Array(3).fill("Asked for changes · same reviewer session")], "The rounds listed for a task that is held");
    check(await run(`${task(FORM)}.textContent.includes("Its review rounds stopped making progress, so nobody is asked for another.")`), "The row doesn't say why the task is held");
  }
  await shown("held", FORM);
  if (!pictures) await list("held-list", FORM);

  // ---- the leader asks the arbiter: the hold stands, and the page says what it said ----
  const asked = await ask({ step: "rounds-arbitrate", leader, arbiter, reason: "The reviewer and the worker read the first criterion differently." });
  check(Boolean(asked.arbitration), `The leader's request to the arbiter: ${JSON.stringify(asked)}`);
  same((await ask({ step: "rounds-task", key: "form" })).listed, { reason: "no-progress", last: "with-arbiter" }, "The task while an arbiter is asked");
  await sleep(900);
  if (!pictures) {
    same(await badge(FORM), "Held for an arbiter", "The task's state while an arbiter is asked");
    check(await run(`/ to rule on it at .* It has until /.test(${task(FORM)}.textContent)`), "The row doesn't say who was asked to rule, and until when");
  }
  await shown("arbiter", FORM);

  // ---- the ruling dismisses the finding: the hold ends, nothing is approved, and the reviewer is asked again ----
  const ruled = await ask({ step: "rounds-rule", by: "referee", ruling: "dismissed", evidence: "form-after.png shows two fields, and neither is the name.", summary: "The screenshot is of the sign-in form, and the name field is gone." });
  same([ruled.dismissed, ruled.upheld, ruled.next], [1, 0, "review-again"], "The arbiter's ruling");
  const after = await ask({ step: "rounds-task", key: "form" });
  same([after.listed, after.status, after.rounds.length], [null, "open", 4], "The task after the ruling: not held, not done, and no round more");
  if (!pictures) {
    await wait(`${task(FORM)}?.querySelector(".team-task-summary .ui-badge")?.textContent.trim().startsWith("Held") === false`, "the hold gone from the task's row");
    check(await run(`${task(FORM)}.textContent.includes("0 upheld, 1 dismissed. A ruling approves nothing.")`), "The row doesn't say what was ruled");
    same((await rounds(FORM)).length, 4, "The rounds listed after a ruling");
  } else await sleep(900);
  await shown("ruled", FORM);

  // ---- the same reviewer approves: the fifth round, by the same session ----
  const approved = await ask({ step: "rounds-round", key: "form", worker: "auth", claim: claims.form, by: "docs", verdict: "approved", says: "Nothing changed since the ruling.", evidence: tests("form.test.ts", "form-after.png"), summary: "Both criteria hold." });
  same(approved.rounds.at(-1), "approved same", "The round after the ruling");
  await listed(FORM, 5);
  if (!pictures) same((await rounds(FORM)).at(-1), [`Round 5 · ${REVIEWS}`, "Approved · same reviewer session", null, "neutral"], "The approving round, as listed");
  await shown("approved", FORM);

  // ---- another task: the reviewer's session taken up again for its second round ----
  const other = (more) => ask({ step: "rounds-round", key: "reset", worker: "mobile", claim: claims.reset, ...more });
  await other({ by: "docs", verdict: "changes-requested", says: "Reset links hold in every time zone.", evidence: tests("reset.test.ts"), summary: "One test is missing.", finding: { criterion: 1, text: "Nothing tests an expired link." } });
  const resumed = await other({
    by: "docs",
    verdict: "changes-requested",
    says: "Added the test for an expired link.",
    evidence: tests("reset.test.ts", "expired.test.ts"),
    summary: "The test is there. It uses one time zone.",
    finding: { criterion: 1, text: "The expired-link test uses one time zone." },
    noted: { session: keys.docs, outcome: "resumed" },
  });
  same(resumed.rounds, ["changes-requested first", "changes-requested resumed"], "The rounds of a task whose reviewer session was taken up again");
  await wait(task(RESET), "the run's second task");
  if (!(await run(`${task(RESET)}.open`))) await click(head(RESET), RESET);
  await run(`${task(FORM)}.open = false; void 0`);
  await listed(RESET, 2);
  if (!pictures) same((await rounds(RESET))[1], [`Round 2 · ${REVIEWS}`, "Asked for changes · same reviewer session, resumed", null, "success"], "A round whose reviewer session was taken up again");
  await shown("resumed", RESET);

  // ---- its session couldn't be taken up for the third: the owner names another reviewer, and the row says why ----
  await ask({ step: "rounds-reviewer", key: "reset", reviewer: second });
  const replaced = await other({
    by: "second",
    verdict: "approved",
    says: "The test covers both sides of the date line.",
    evidence: tests("reset.test.ts", "expired.test.ts", "date-line.test.ts"),
    summary: "Both criteria hold.",
    noted: { session: keys.docs, outcome: "not-resumed", reason: "gone" },
  });
  same(replaced.rounds, ["changes-requested first", "changes-requested resumed", "approved replaced gone"], "The rounds of a task whose reviewer was replaced");
  await listed(RESET, 3);
  if (!pictures)
    same(
      (await rounds(RESET))[2],
      [`Round 3 · Claude Code · ${LONG}`, "Approved · reviewer replaced", "The earlier session wasn't resumed because its client no longer had that conversation.", "warning"],
      "A round whose reviewer was replaced, with the engine's reason",
    );
  await shown("replaced", RESET);
  if (!pictures) await list("replaced-list", RESET);
  // Nothing of this was the owner's to decide but the reviewer they named: no policy step was counted.
  same((await ask({ step: "autonomy-view", run: RUN })).acts.length, 0, "Steps counted against the policy by review rounds");
};
