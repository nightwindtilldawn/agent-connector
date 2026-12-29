// The project coordinator in the Team room (docs/adr/0012-project-coordinator-and-team-conversation.md).
// Run with capture.mjs --only room --room coordinator. Every request goes to the private, synthetic engine: three
// workstreams with their own leaders, runs and turn limits, and one free session the owner appoints. The owner's part
// is pressed in the page, the authority included: this window is the desktop app's, as the engine sees it. The
// coordinator's part is played through its own tool.
module.exports = async ({ ask, open, room, run, wait, check, shot, size, fits, click, type, button, labelled, field, says, row, radio, composer, sleep, THEMES }) => {
  const wide = [1440, 900];
  const SIDE = ".team-side";
  const COORDINATOR = `${SIDE} [aria-label="Project coordinator"]`;
  const TURNS = `${SIDE} [aria-label="Project turns"]`;
  const NEEDS = `${SIDE} [aria-label="Needs you"]`;
  const TO = ".team-compose-to";
  /** The one session that leads nothing: the owner appoints it. */
  const FREE = "Docs and reviews";
  const sendable = () => run(`(()=>{const b=${button("Send", ".team-compose")};return Boolean(b)&&b.getAttribute("aria-disabled")!=="true"})()`);
  const picture = async (label, theme) => {
    for (const at of [wide, [390, 800]]) {
      await size(at);
      await sleep(180);
      // In a narrow window the overview is opened over the conversation: that is where the coordinator is.
      const opener = `document.querySelector('.team:not([data-side=open]) [aria-label^="Show the overview"]')`;
      if (at[0] < 700 && (await run(`Boolean(${opener})`))) await click(opener);
      const file = `coordinator-${label}-${theme}-${at[0]}x${at[1]}`;
      await fits(file);
      await shot(file);
    }
    await size(wide);
    await sleep(180);
  };
  const runs = (streams) => ask({ step: "coordinator-runs", streams });
  const same = (a, b, what) => check(JSON.stringify(a) === JSON.stringify(b), `${what}: ${JSON.stringify(a)} became ${JSON.stringify(b)}`);

  await open({ web: "this", replies: true });
  const streams = await ask({ step: "coordinator-begin" });
  await room();
  await click(row("All workstreams"));
  await wait(says("All Workstreams", ".team-main h1"), "all workstreams");

  // ---- no coordinator: workstreams go on by themselves, and nobody is written to by default ----
  await wait(says("Workstreams run independently.", COORDINATOR), "the overview without a coordinator");
  check(await run(says("Choose one session", ".team-compose")), "Without a coordinator the composer chose a recipient by itself");
  check(await run(says("0 / 60 used", TURNS)), "The project's turns aren't the sum of its three runs");
  const before = await runs(streams);
  same(before.runs.map((r) => r.state), ["running", "running", "running"], "The runs at the start");
  for (const theme of THEMES) {
    await room("", theme);
    await wait(says("Workstreams run independently.", COORDINATOR), "the overview without a coordinator");
    await picture("none", theme);
  }
  await room();
  await wait(says("Workstreams run independently.", COORDINATOR), "the overview after a reload");

  // ---- appointing one changes no run, leader or limit, and allows nothing ----
  await click(button("Appoint coordinator", COORDINATOR));
  await wait(says("allows nothing by itself", "dialog[open]"), "what appointing does and doesn't do");
  const offered = await run(`[...${field("Session", "dialog[open]")}.options].map((o)=>o.textContent)`);
  check(offered.some((o) => o.includes(FREE)) && !offered.some((o) => ["Auth", "Mobile", "Lead the login work"].some((leads) => o.includes(leads))), `A session that leads was offered as coordinator: ${offered.join(" | ")}`);
  await type(field("Session", "dialog[open]"), await run(`[...${field("Session", "dialog[open]")}.options].find((o)=>o.textContent.includes(${JSON.stringify(FREE)})).value`), "the free session");
  await shot("coordinator-appoint-light-1440x900");
  await click(button("Appoint", "dialog[open]"));
  await wait(says(FREE, COORDINATOR), "the appointed coordinator");
  await wait(says("No authority", COORDINATOR), "a coordinator with no authority yet");
  same(before, await runs(streams), "Appointing a coordinator changed a run");
  await wait(says(FREE, TO), "all workstreams are written to the coordinator");
  check(await run(says("Coordinator", TO)), "The recipient row doesn't say the coordinator's part");

  // ---- the authority is the desktop app's to write: a browser page is refused, in the engine's words ----
  await click(button("Manage authority", COORDINATOR));
  await wait(says("Write an authority", "dialog[open]"), "the authority form");
  await type(field("Objective", "dialog[open]"), "Keep the three workstreams moving toward Friday's release.", "objective");
  const tick = (label) => `[...document.querySelectorAll("dialog[open] label")].find((el)=>el.textContent.trim().startsWith(${JSON.stringify(label)}))?.querySelector("input")`;
  for (const label of ["Checkout", "Mobile app", "Help pages", "Move unused turns between runs", "Set which workstream goes first"]) await click(tick(label));
  check(await run(says("The project's total never grows. Only you raise a limit.", "dialog[open]")), "The form doesn't say that turns only move");
  for (const theme of THEMES) {
    if (theme !== "light") continue;
    await shot("coordinator-authority-form-light-1440x900");
  }
  check((await ask({ step: "coordinator-view" })).authority === null, "An authority stood before the owner wrote one");
  // This window is the desktop app's, as the engine sees it. A browser page is refused (test/team-coordination.test.ts).
  await click(button("Write authority", "dialog[open]"));
  await wait(`!document.querySelector("dialog[open]")`, "the authority is written and the dialog closes");
  await wait(`${says("Authority", COORDINATOR)} && !${says("No authority", COORDINATOR)}`, "the authority the owner wrote");
  await wait(says("0 of 40 acts used", COORDINATOR), "how the authority stands");
  const written = (await ask({ step: "coordinator-view" })).authority;
  same(Object.keys(written.powers).sort(), ["priority", "turns"], "The powers the owner ticked");
  same(written.scope.map((s) => s.workstream), streams, "The workstreams the owner ticked");
  same(before, await runs(streams), "Writing an authority changed a run");

  // ---- the coordinator acts through its tool: turns move, the total stays, and what it can't decide comes to the owner ----
  await ask({ step: "coordinator-acts", streams });
  await wait(says("2 of 40 acts used", COORDINATOR), "the coordinator's two acts");
  await wait(says("Needs you (2)", NEEDS), "the coordinator's two requests");
  const after = await runs(streams);
  check(after.total === before.total, `A move changed the project's total: ${before.total} became ${after.total}`);
  same(after.runs.map((r) => r.turnLimit), [18, 26, 16], "The limits after the coordinator's move");
  same(after.runs.map((r) => [r.state, r.leader]), before.runs.map((r) => [r.state, r.leader]), "The coordinator's acts changed a state or a leader");
  check(await run(says("8 turns more for Help pages", NEEDS)), "The request for turns isn't said with its numbers");
  check(await run(says("from 16 to 24, and the project's total from 60 to 68", NEEDS)), "The request doesn't say what accepting it would change");
  check(await run(says("counts turns, not spending", NEEDS)), "The request doesn't say that turns aren't spending");
  check(await run(says("A decision outside the coordinator's authority", NEEDS)), "The decision in words isn't listed");
  await click(`[...document.querySelectorAll(${JSON.stringify(`${SIDE} summary`)})].find((el)=>el.textContent.includes("Coordinator activity"))`);
  await wait(says("Moved 6 turns from Checkout to Mobile app. Their limits are now 18 and 26. The project's total stayed the same.", SIDE), "the move in the activity");
  check(await run(says("Set which workstream goes first: Mobile app, then Checkout.", SIDE)), "The order isn't in the activity");
  check(await run(says("Checkout is waiting on a fixture", SIDE)), "An act is shown without the coordinator's reason");
  await wait(says("I moved 6 unused turns", ".team-main"), "the coordinator's own words in the conversation of all workstreams");
  for (const theme of THEMES) {
    await room("", theme);
    await wait(says("Needs you (2)", NEEDS), "the requests after a reload");
    await click(`[...document.querySelectorAll(${JSON.stringify(`${SIDE} summary`)})].find((el)=>el.textContent.includes("Coordinator activity"))`);
    await picture("acting", theme);
  }
  await room();
  await wait(says("Needs you (2)", NEEDS), "the requests after a reload");

  // ---- activity: what the owner sent from here, with the one session it went to, beside what the coordinator did ----
  await run(`(() => { const real = window.fetch; window.replies = []; window.fetch = (input, init = {}) => { if ((init.method ?? "GET") === "POST" && /\\/reply$/.test(String(input))) window.replies.push(String(input)); return real(input, init); }; })()`);
  await type(composer, "Which workstream is closest to done?", "a message to the coordinator");
  await click(button("Send", ".team-compose"), "Send");
  await wait(`${composer}.value === ""`, "the message, sent");
  const ACTIVITY = '.team-main [aria-label="Activity"]';
  const openActivity = async () => {
    await click(radio("What to show", "Activity"), "Activity");
    await wait(says("Moved 6 turns from Checkout to Mobile app.", ACTIVITY), "the coordinator's move in the activity");
    await wait(says("Which workstream is closest to done?", ACTIVITY), "the owner's message in the activity");
  };
  await openActivity();
  check((await run("window.replies.length")) === 1, `One message made ${await run("window.replies.length")} deliveries`);
  check(await run(`document.querySelectorAll(${JSON.stringify(`${ACTIVITY} [data-kind=sent]`)}).length === 1`), "The activity doesn't list the one message once");
  check(await run(`document.querySelectorAll(${JSON.stringify(`${ACTIVITY} [data-kind=act]`)}).length === 2`), "The activity doesn't list the coordinator's two acts");
  check(await run(says("Checkout is waiting on a fixture", ACTIVITY)), "An act in the activity is shown without the coordinator's reason");
  await click(radio("Which activity", "Sent by you"), "Sent by you");
  await wait(`!${says("Moved 6 turns", ACTIVITY)}`, "only what the owner sent");
  check(await run(says("Which workstream is closest to done?", ACTIVITY)), "Sent by you doesn't list the owner's message");
  await click(radio("Which activity", "Automatic"), "Automatic");
  await wait(`!${says("Which workstream is closest to done?", ACTIVITY)}`, "only what was done without the owner");
  check(await run(says("Moved 6 turns", ACTIVITY)), "Automatic doesn't list the coordinator's move");
  await click(radio("Which activity", "All"), "All");
  // The receipt: one session, named with its agent and its id, and no other.
  const receipt = button("Receipt", ACTIVITY);
  // As a person presses it: the button has the focus, and gets it back when the receipt closes.
  await wait(receipt, "Receipt");
  await run(`${receipt}.focus(); void 0`);
  await click(receipt, "Receipt");
  await wait(says("0 other sessions", "dialog[open]"), "the receipt");
  await wait(says("1 recipient · 0 other sessions", "dialog[open]"), "the receipt of a delivered message");
  for (const part of [FREE, "Claude Code", "This session, as itself", "from All workstreams", "Session id", "Delivery id"])
    check(await run(says(part, "dialog[open]")), `The receipt doesn't say: ${part}`);
  check(await run(`document.querySelector("dialog[open] .team-receipt-text").textContent === "Which workstream is closest to done?"`), "The receipt doesn't carry the words that were sent");
  await shot("coordinator-receipt-light-1440x900");
  await click(button("Done", "dialog[open]"), "Done");
  await wait(`!document.querySelector("dialog[open]")`, "the receipt closed");
  check(await run(`document.activeElement === ${receipt}`), "Closing the receipt didn't give the focus back to its button");
  for (const theme of THEMES) {
    await room("", theme);
    await wait(says("Needs you (2)", NEEDS), "the requests after a reload");
    await openActivity();
    await picture("activity", theme);
  }
  await room();
  await wait(says("Needs you (2)", NEEDS), "the requests after a reload");

  // ---- the owner moves turns too: only within what a run can spare, and never over what another window changed ----
  await click(button("Move turns", TURNS));
  await wait(says("The project's total stays at 60 turns.", "dialog[open]"), "the move dialog");
  const options = await run(`[...${field("From", "dialog[open]")}.options].map((o)=>o.textContent)`);
  same(options, ["Checkout · 18 left", "Mobile app · 26 left", "Help pages · 16 left"], "What each run has left");
  const pickRun = async (label, name) => type(field(label, "dialog[open]"), await run(`[...${field(label, "dialog[open]")}.options].find((o)=>o.textContent.startsWith(${JSON.stringify(name)})).value`), `${label} ${name}`);
  await pickRun("From", "Mobile app");
  await pickRun("To", "Help pages");
  await type(field("Turns to move", "dialog[open]"), "40", "more than it can spare");
  await wait(says("Mobile app can give at most 25.", "dialog[open]"), "the most a run can give");
  check(!(await run(`Boolean(${button("Move turns", "dialog[open]")})`)), "A move of more than a run can spare could be pressed");
  await type(field("Turns to move", "dialog[open]"), "3", "three turns");
  await wait(says("Mobile app will have 23 left. Help pages will have 19 left.", "dialog[open]"), "what the move leaves");
  await shot("coordinator-move-light-1440x900");
  // Another window moves turns first, and this page hasn't read it yet: its move was typed over a total that is no
  // longer the one. The page's reads are held so that the press is made over what it showed.
  await run(`(() => { const real = window.fetch; window.fetch = (url, init) => (String(url).includes("/working-state/runs?project=") ? new Promise(() => {}) : real(url, init)); })()`);
  await ask({ step: "coordinator-moved-elsewhere", streams });
  await run(`${button("Move turns", "dialog[open]")}.click()`);
  await wait(says("The turn limits of this project changed since you opened this. Nothing changed.", "dialog[open]"), "the stale move is refused");
  same((await runs(streams)).runs.map((r) => r.turnLimit), [17, 26, 17], "A stale move changed a limit");
  await shot("coordinator-move-stale-light-1440x900");
  await room();
  await wait(says("Needs you (2)", NEEDS), "the page after the refusal");
  await click(button("Move turns", TURNS));
  await pickRun("From", "Mobile app");
  await pickRun("To", "Help pages");
  await type(field("Turns to move", "dialog[open]"), "3", "three turns");
  await click(button("Move turns", "dialog[open]"));
  await wait(`!document.querySelector("dialog[open]")`, "the move is made and the dialog closes");
  const moved = await runs(streams);
  same(moved.runs.map((r) => r.turnLimit), [17, 23, 20], "The limits after the owner's move");
  check(moved.total === 60, `The owner's move changed the total: ${moved.total}`);

  // ---- only the owner raises a limit: the request says what it changes now, and declining changes nothing ----
  await wait(says("4 turns more for Help pages", NEEDS), "the request, counted from the limit the run has now");
  check(await run(says("from 20 to 24, and the project's total from 60 to 64", NEEDS)), "The request wasn't counted again after the moves");
  const allow = button("Allow 4 turns more", NEEDS);
  await click(allow);
  await wait(button("Allow 4 turns more", `${NEEDS} .ui-confirm`), "the owner is asked before a limit is raised");
  await shot("coordinator-raise-light-1440x900");
  await click(button("Allow 4 turns more", `${NEEDS} .ui-confirm`));
  await wait(says("Needs you (1)", NEEDS), "the request is decided");
  const raised = await runs(streams);
  same(raised.runs.map((r) => r.turnLimit), [17, 23, 24], "The limits after the owner allowed more");
  check(raised.total === 64, `Accepting the request left the total at ${raised.total}`);
  await wait(says("0 / 64 used", TURNS), "the new total");
  await click(button("Mark as read", NEEDS));
  await wait(says("Nothing needs you.", NEEDS), "nothing is left to decide");

  // ---- one project's runs are paused together, each run keeps its own state, and nothing else is touched ----
  await click(button("Pause this project", TURNS));
  await wait(says("Other projects go on.", `${TURNS} .ui-confirm`), "what a project pause covers");
  await shot("coordinator-pause-light-1440x900");
  await click(button("Pause this project", `${TURNS} .ui-confirm`));
  await wait(button("Resume this project", TURNS), "the project is paused");
  const paused = await runs(streams);
  same(paused.runs.map((r) => r.state), ["paused", "paused", "paused"], "A project pause");
  same(paused.runs.map((r) => [r.leader, r.turnLimit]), raised.runs.map((r) => [r.leader, r.turnLimit]), "A pause changed a leader or a limit");
  // The owner can still write while it is paused, to exactly the coordinator.
  await type(composer, "Hold the release notes until the tax fixture is in.", "a message to the coordinator");
  check(await sendable(), "A paused project couldn't be written to");
  await click(button("Resume this project", TURNS));
  await click(button("Resume this project", `${TURNS} .ui-confirm`));
  await wait(button("Pause this project", TURNS), "the project goes on");
  same((await runs(streams)).runs.map((r) => r.state), ["running", "running", "running"], "A project resume");

  // ---- withdrawing the authority and removing the coordinator change no run, and no draft goes anywhere by itself ----
  await click(button("Manage authority", COORDINATOR));
  await wait(says("Move unused turns between runs.", "dialog[open]"), "what the authority allows");
  for (const theme of THEMES) {
    if (theme !== "light") continue;
    await shot("coordinator-authority-light-1440x900");
  }
  await click(button("Withdraw authority", "dialog[open]"));
  await click(button("Withdraw", "dialog[open] .ui-confirm"));
  await wait(says("You withdrew the authority.", "dialog[open]"), "the authority is withdrawn");
  same(raised, await runs(streams), "Withdrawing the authority changed a run");
  await click(button("Remove coordinator…", "dialog[open]"));
  await wait(says("Workstream leaders, tasks and turn limits stay in place", "dialog[open] .ui-confirm"), "what removing leaves");
  await click(button("Remove", "dialog[open] .ui-confirm"));
  await wait(says("Workstreams run independently.", COORDINATOR), "no coordinator again");
  same(raised, await runs(streams), "Removing the coordinator changed a run");
  // The draft was begun for the coordinator. It stays, it is held, and it isn't moved to anybody else.
  check((await run(`${composer}.value`)) === "Hold the release notes until the tax fixture is in.", "Removing the coordinator lost the draft");
  check(!(await sendable()), "A draft for a coordinator that is gone could be sent");
  check(await run(says("Confirm the recipient again", ".team-compose")) || (await run(says("Choose", ".team-compose"))), "The held draft doesn't say what to do");
  for (const theme of THEMES) {
    await room("", theme);
    await wait(says("Workstreams run independently.", COORDINATOR), "no coordinator after a reload");
    await picture("removed", theme);
  }
};
