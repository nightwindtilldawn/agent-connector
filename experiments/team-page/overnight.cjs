// "Before you leave", the unattended check, in the Team room (docs/team-overnight.md). Run with capture.mjs --only
// room --room overnight. Every request goes to the private, synthetic engine: three workstreams with their own leaders
// and runs, a free session and one more that reviews. The walk is in the run of one workstream, whose plan has three
// tasks, one of them with a long title.
//
// It follows the check through each of its answers: something stops the run now (no policy), nothing stops it now
// with what comes at a known time, what would stop it if it happens and what was looked at, something that couldn't
// be determined, and several things that stop it at once, with long lines. Then a check that fails over one that was
// read (what was read is kept as an earlier reading, and nothing is said of now), a check that is still being read,
// and one that was never read. What changes for the run is played on the
// engine, as from another window; the owner's part ("Check again", with the keyboard too) is pressed in the page, and
// what the page lists is compared with the engine's own answer, line by line.
//
// With `pictures` (capture.mjs --pictures) it takes one picture of any build of the page, an earlier one too: the
// place in the overview where the check stands, or would.
module.exports = async (tools) => {
  const { ask, open, room, run, wait, focused, check, tap, click, says, row, sleep, pictures } = tools;
  const SIDE = ".team-side";
  const WORKSTREAM = "Checkout";
  const OTHER = "Mobile app";
  const NAMES = { lead: "Claude Code · Lead the login work", auth: "Codex · Auth", mobile: "Codex · Mobile", docs: "Claude Code · Docs and reviews", second: "Claude Code · Second reviewer" };
  const LONG = "Compare the tax tables of every state and province with last year's, and list each rate that changed with its source";

  // ---- the check and its parts ----
  const details = (text) => `[...document.querySelectorAll(${JSON.stringify(`${SIDE} details`)})].find((d) => d.querySelector(":scope > summary")?.textContent.includes(${JSON.stringify(text)}))`;
  const SECTION = details("Before you leave");
  /** The check's own box: its section, a refusal under it, and the lines that are always in view. */
  const ROOT = `${SECTION}?.parentElement`;
  /** The state in the section's title, and the time it was read at, which stands under it while the section is closed. */
  const META = `(${SECTION}?.querySelector(":scope > summary .ui-disclosure-meta")?.textContent.trim() ?? null)`;
  const meta = () => run(META);
  const titled = (state) => `${META} === ${JSON.stringify(state)} && (${SECTION}.open || /^Read at .+\\.$/.test([...${ROOT}.querySelectorAll(":scope > p")].map((p) => p.textContent).join("")))`;
  const lines = (inside) =>
    run(`[...(${inside}?.querySelectorAll(":scope > .ui-status-list > li") ?? [])].map((li) => ({ label: li.querySelector(".ui-status-label")?.textContent.trim(), value: li.querySelector(".ui-status-value")?.textContent.trim(), note: li.querySelector(".ui-status-note")?.textContent.trim() ?? "", tone: [...(li.querySelector(".ui-dot")?.classList ?? [])].find((c) => c.startsWith("ui-dot--"))?.slice(8) ?? "neutral" }))`);
  const part = (text) => `[...(${SECTION}?.querySelectorAll("details") ?? [])].find((d) => d.querySelector(":scope > summary")?.textContent.includes(${JSON.stringify(text)}))`;
  const AGAIN = `[...(${SECTION}?.querySelectorAll("button") ?? [])].find((b) => b.textContent.trim() === "Check again")`;
  const badge = () => run(`(() => { const b = ${SECTION}?.querySelector(".ui-actions .ui-badge"); return b ? [b.textContent.trim().replace(/ at .*$/, ""), [...b.classList].find((c) => c.startsWith("ui-badge--"))?.slice(10) ?? "neutral", Boolean(b.querySelector("svg"))] : null; })()`);
  const refusal = `${ROOT}?.querySelector(":scope > .ui-notice--danger")`;
  const same = (a, b, what) => check(JSON.stringify(a) === JSON.stringify(b), `${what}: ${JSON.stringify(a)}, not ${JSON.stringify(b)}`);
  const pictured = require("./pictured.cjs")(tools, { room: "overnight", heard: () => ["lead", "auth", "mobile", "docs", "second"].filter((p) => !away.has(p)) });
  const away = new Set();
  const opened = async (on) => {
    if ((await run(`${SECTION}.open`)) !== on) await click(`${SECTION}.querySelector(":scope > summary")`, "Before you leave");
    await sleep(150);
  };
  /** The check read again, as the owner asks: with the pointer, or with Enter on the button once it has the focus. */
  const again = async (keyboard = false) => {
    await opened(true);
    if (keyboard) {
      await focused();
      await run(`${SECTION}.querySelector(":scope > summary").focus(); void 0`);
      await tap("Tab");
      check(await run(`document.activeElement === ${AGAIN}`), "Tab from the section's heading doesn't reach Check again");
      check(await run(`${AGAIN}.matches(":focus-visible")`), "The keyboard's focus on Check again isn't one the page draws");
      await tap("Enter", "\r");
    } else await click(AGAIN, "Check again");
    await sleep(400);
    await wait(`${AGAIN} && !${AGAIN}.disabled && ${AGAIN}.getAttribute("aria-busy") !== "true"`, "the check read again");
  };
  const PART = { run: "Run", policy: "Policy", turns: "Turns", leading: "Leader", tasks: "Tasks", reviews: "Reviews", workers: "Workers", waits: "Waits", sessions: "Session", coordination: "Coordinator" };
  const TONE = { now: "danger", at: "info", if: "warning", unknown: "warning", holds: "neutral" };
  /** What the page should list for these lines of the engine's answer: each with its part, tasks and session, and both sentences. */
  const expected = (answer, ...when) =>
    answer.lines
      .filter((l) => when.includes(l.when))
      .map((l) => ({ label: [PART[l.part], ...(l.keys.length ? [l.keys.join(", ")] : []), ...(l.session ? [NAMES[l.session.slice(l.session.indexOf(":") + 1)]] : [])].join(" · "), note: l.can ? `${/[.!?]$/.test(l.says) ? l.says : `${l.says}.`} ${l.can}` : l.says, tone: TONE[l.when] }));
  const shownAs = (rows) => rows.map(({ label, note, tone }) => ({ label, note, tone }));
  /** The page's lines against the engine's own answer of the same moment: every line, in the engine's order. */
  const agrees = async (RUN, what) => {
    const answer = await ask({ step: "overnight-check", run: RUN });
    same(shownAs(await lines(ROOT)), expected(answer, "now", "at", "unknown"), `${what}: what stays in view`);
    await opened(true);
    same(shownAs(await lines(`${part("Would stop it if it happens")}?.querySelector(":scope > .ui-disclosure-body")`)), expected(answer, "if"), `${what}: what would stop it`);
    same(shownAs(await lines(`${part("Looked at")}?.querySelector(":scope > .ui-disclosure-body")`)), expected(answer, "holds"), `${what}: what was looked at`);
    return answer;
  };
  /** The page's own reads of the check are answered this way from here on: never (`waits`), refused (`fails`), or by the engine again. */
  const answers = (how) =>
    run(`(() => { window.__fetch ??= window.fetch; window.fetch = (input, init) => (!String(input).includes("/api/v1/working-state/overnight") || ${JSON.stringify(how)} === "engine" ? window.__fetch(input, init)
      : ${JSON.stringify(how)} === "waits" ? new Promise(() => {}) : Promise.reject(new TypeError("Failed to fetch"))); })()`);
  /** The run is shown anew: the check is read once for the run it is shown for. */
  const shownAnew = async () => {
    await click(row(OTHER));
    await wait(says(OTHER, ".team-main h1"), "another workstream");
    await click(row(WORKSTREAM));
    await wait(says(WORKSTREAM, ".team-main h1"), "the workstream again");
    await wait(pictures ? details("Without asking") : SECTION, "the overview of the workstream's run");
    await sleep(500);
  };

  await open({ web: "this" });
  const streams = await ask({ step: "coordinator-begin" });
  const second = await ask({ step: "session-joins", player: "second", agent: "claude", title: "Second reviewer", stream: streams[0] });
  const keys = await ask({ step: "autonomy-keys" });
  const { run: RUN } = await ask({
    step: "workstream-work",
    stream: streams[0],
    reviewer: second,
    tasks: [
      ["taxes", "Verify the tax tables", "docs"],
      ["rates", LONG, "docs", { dependencies: ["taxes"] }],
      ["notes", "Write the release notes", "docs", { dependencies: ["rates"] }],
    ],
  });
  // Every session with a part in the run is connected, and its client reported the tool list as it is now, as a
  // connected one does by itself. Of one that reported nothing the check says that its tools aren't known, in view.
  for (const by of ["auth", "docs", "second"]) await ask({ step: "autonomy-reports", by });
  await room();
  await click(row(WORKSTREAM));
  await wait(says(WORKSTREAM, ".team-main h1"), "the workstream");
  await wait(details("Without asking"), "the overview of the workstream's run");

  // ---- an earlier build has the overview and nothing of the check: the place where it stands ----
  if (pictures) {
    await sleep(600);
    await pictured("stops", details("Without asking"));
    return;
  }

  // ---- no policy: something stops the run now, and that is in view without opening anything ----
  await wait(SECTION, "Before you leave, in the workstream's overview");
  await wait(`${ROOT}.querySelectorAll(":scope > .ui-status-list > li").length > 0`, "the check, read when the run is shown");
  check(!(await run(`${SECTION}.open`)), "The section is open before the owner opened it");
  same(await meta(), "Stops now", "The section's state with no policy");
  const first = await agrees(RUN, "No policy");
  same(first.goesOn, "no", "The engine's answer with no policy");
  check(first.lines.some((l) => l.id === "policy-none" && l.when === "now"), `The engine doesn't say that no policy was written: ${JSON.stringify(first.lines.map((l) => l.id))}`);
  same(await badge(), ["Stops now", "danger", true], "The state beside Check again: its words, its tone and its icon");
  check(await run(`${SECTION}.textContent.includes("it changes nothing, allows nothing and promises nothing. Every step is still decided when it is taken.")`), "The section doesn't say that the check allows nothing");
  await opened(false);
  await pictured("stops", SECTION);
  await opened(true);
  await pictured("stops-open", SECTION);

  // ---- a policy stands and every session is there: nothing stops it now, and what comes at a known time stays in view ----
  await ask({ step: "overnight-change", run: RUN, develops: { mode: "observe", wake: false, github: false } });
  const written = await ask({ step: "policy-writes", run: RUN, change: { workers: [second], standby: [keys.docs], succession: "familiar", reviewRounds: 2, endGoneClaims: true } });
  check(typeof written.revision === "number", `The policy wasn't written: ${JSON.stringify(written)}`);
  // Nobody asks: the page learns that the policy is another one, and reads the check again by itself.
  await wait(titled("Nothing stops it now"), "a run that nothing stops now, read by the page itself");
  // And once more when the owner asks, with the keyboard.
  await again(true);
  await wait(titled("Nothing stops it now"), "a run that nothing stops now");
  const ready = await agrees(RUN, "A policy that stands");
  same(ready.goesOn, "yes", "The engine's answer with a policy that stands");
  same(await badge(), ["Nothing stops it now", "success", true], "The state beside Check again once nothing stops the run");
  const inView = await lines(ROOT);
  check(inView.length === 1 && inView[0].label === "Policy · taxes, rates, notes" && inView[0].value.startsWith("At ") && inView[0].tone === "info", `What comes at a known time isn't in view: ${JSON.stringify(inView)}`);
  same(await run(`[${part("Would stop it if it happens")}, ${part("Looked at")}].map((d) => [d?.open, d?.querySelector(":scope > summary .ui-disclosure-meta")?.textContent.trim()])`), [[false, String(expected(ready, "if").length)], [false, String(expected(ready, "holds").length)]], "The two lists that open on request, shut, each with its number");
  await pictured("ready", SECTION);
  await opened(false);
  await pictured("ready-closed", SECTION);

  // ---- what would stop it if it happens, and what was looked at: each opens with the keyboard ----
  await opened(true);
  await focused();
  await run(`${part("Would stop it if it happens")}.querySelector(":scope > summary").focus(); void 0`);
  await tap("Enter", "\r");
  check(await run(`${part("Would stop it if it happens")}.open`), "Enter didn't open what would stop the run");
  await pictured("would-stop", part("Would stop it if it happens"));
  await run(`${part("Would stop it if it happens")}.open = false; ${part("Looked at")}.querySelector(":scope > summary").focus(); void 0`);
  await tap("Enter", "\r");
  check(await run(`${part("Looked at")}.open`), "Enter didn't open what was looked at");
  const fine = await lines(`${part("Looked at")}?.querySelector(":scope > .ui-disclosure-body")`);
  check(fine.length > 0 && fine.every((l) => l.value === "Fine" && l.tone === "neutral"), `What was looked at isn't said as fine, in words: ${JSON.stringify(fine)}`);
  await pictured("looked-at", part("Looked at"));
  await run(`${part("Looked at")}.open = false; void 0`);

  // ---- something couldn't be determined: said as that, never as fine ----
  await ask({ step: "overnight-change", run: RUN, untold: ["docs"] });
  await again();
  await wait(titled("Not all known"), "a check that couldn't determine everything");
  const unknown = await agrees(RUN, "A session of which nothing can be told");
  same(unknown.goesOn, "unknown", "The engine's answer when a session's presence can't be told");
  same(await badge(), ["Not all known", "warning", true], "The state beside Check again when something couldn't be determined");
  check((await lines(ROOT)).some((l) => l.label === `Session · taxes, rates, notes · ${NAMES.docs}` && l.value === "Not known" && l.tone === "warning"), "The session of which nothing can be told isn't in view");
  await opened(false);
  await pictured("unknown", SECTION);

  // ---- several things stop it at once: the run is paused, its leader and its reviewer are gone, a task is the owner's ----
  away.add("auth").add("second");
  await ask({ step: "overnight-change", run: RUN, told: ["docs"], pause: true, close: ["auth", "second"] });
  await ask({ step: "task-edited", run: RUN, key: "rates", title: LONG.replace("list each rate", "name each rate") });
  await again();
  await wait(titled("Stops now"), "a run that several things stop");
  const many = await agrees(RUN, "Several things that stop the run");
  const stops = many.lines.filter((l) => l.when === "now").map((l) => l.id);
  check(["run-paused", "leader-gone", "task-waits", "session-gone"].every((id) => stops.includes(id)), `The engine doesn't name each thing that stops the run: ${JSON.stringify(stops)}`);
  check((await lines(ROOT)).filter((l) => l.tone === "danger").length === stops.length, "What stops the run now isn't all in view");
  await opened(false);
  await pictured("stops-many", SECTION);
  await pictured("stops-many-end", `[...${ROOT}.querySelectorAll(":scope > .ui-status-list > li")].at(-1)`, { block: "end" });

  // ---- a check that fails over one that was read: the refusal, and what was read stays as what was read at its time.
  // Neither the title nor the state beside the button says anything of now ----
  await answers("fails");
  await opened(true);
  await click(AGAIN, "Check again");
  await wait(refusal, "the failed check, said in the page");
  check((await lines(ROOT)).length === expected(many, "now", "at", "unknown").length, "A failed check took away what was read before");
  same(await meta(), "Couldn't be read", "The section's state after a check that failed over one that was read");
  same(await badge(), ["Read", "neutral", false], "The state beside Check again after a failed check: the earlier reading with its time, in no state's colour");
  check(await run(`/^Read at .+: Stops now$/.test(${SECTION}.querySelector(".ui-actions .ui-badge").textContent.trim())`), "The earlier reading isn't said with its time and what it read");
  const failure = await run(`${refusal}.textContent`);
  check(/didn't answer\. What is listed here was read at .+ and may no longer be so\./.test(failure), `The failure and what is kept in spite of it aren't one message: ${failure}`);
  check(await run(`${ROOT}.querySelectorAll(":scope > .ui-notice").length === 1`), "A failed check is said in more than one notice");
  check((await lines(ROOT)).every((l) => l.tone === "neutral") && !(await run(`[...${ROOT}.querySelectorAll(".ui-status-value")].some((v) => v.textContent.trim() === "Now")`)), "An earlier reading still says what is so now");
  check(await run(`!${AGAIN}.disabled`), "Check again can't be pressed after a failed check");
  // The notice stands clear of what is above and below it.
  const gaps = await run(`(() => { const [n, l] = [${refusal}, ${ROOT}.querySelector(":scope > .ui-status-list")].map((e) => e.getBoundingClientRect()); return [n.top - ${SECTION}.getBoundingClientRect().bottom, l.top - n.bottom]; })()`);
  check(gaps.every((g) => g >= 8), `The failure touches what is beside it: ${JSON.stringify(gaps)}`);
  await pictured("check-failed", SECTION);
  await opened(false);
  await pictured("check-failed-closed", SECTION);

  // ---- tried again from the notice, with the section closed and the keyboard: it stays while it is read, a second
  // failure leaves the focus where it is, and an answer takes the notice away and leaves the focus on the heading ----
  const RETRY = `[...(${refusal}?.querySelectorAll("button") ?? [])].find((b) => b.textContent.trim() === "Try again")`;
  await focused();
  await run(`${RETRY}.focus(); void 0`);
  await tap("Enter", "\r");
  await sleep(400);
  await wait(`${RETRY} && ${RETRY}.getAttribute("aria-busy") !== "true"`, "the check tried again, and refused again");
  check(await run(`document.activeElement === ${RETRY}`), "A second failure takes the focus from Try again");
  await answers("engine");
  await tap("Enter", "\r");
  await wait(`${ROOT} && !${refusal}`, "the notice gone once the check was read");
  await sleep(200);
  check(await run(`document.activeElement === ${SECTION}.querySelector(":scope > summary")`), "The focus isn't on the section's heading after Try again was answered");
  same(await meta(), "Stops now", "The section's state once Try again was answered");

  // ---- still being read: nothing is listed, and nothing is said to be fine ----
  await answers("waits");
  await shownAnew();
  await wait(SECTION, "the check's section, for a run shown anew");
  same(await meta(), "Checking", "The section's state while the check is read");
  same(await lines(ROOT), [], "Lines listed before the check was read");
  await opened(true);
  same(await badge(), null, "A state beside Check again before the check was read");
  check(await run(`${AGAIN}.getAttribute("aria-busy") === "true" || ${AGAIN}.disabled`), "Check again can be pressed while the check is read");
  await pictured("checking", SECTION);

  // ---- never read: the refusal, and "Not checked" ----
  await answers("fails");
  await shownAnew();
  await wait(refusal, "a check that couldn't be read");
  same(await meta(), "Not checked", "The section's state when the check couldn't be read");
  same(await lines(ROOT), [], "Lines listed for a check that couldn't be read");
  await pictured("not-checked", SECTION);
  await opened(true);
  await pictured("not-checked-open", SECTION);

  // ---- read again by the engine, and gone with the run ----
  await answers("engine");
  await again();
  await wait(titled("Stops now"), "the check, read again");
  check(!(await run(`Boolean(${refusal})`)), "The refusal is still shown after the check was read");
  await ask({ step: "overnight-change", run: RUN, ends: true });
  await wait(`!${SECTION}`, "no check for a run that has ended");
};
