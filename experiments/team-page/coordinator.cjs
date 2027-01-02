// The project coordinator in the Team room (docs/adr/0012-project-coordinator-and-team-conversation.md).
// Run with capture.mjs --only room --room coordinator. Every request goes to the private, synthetic engine: three
// workstreams with their own leaders, runs and turn limits, and one free session the owner appoints, once to read and
// report and once with its authority in the same window. The owner's part is pressed in the page, the authority included: this window is the desktop app's, as the engine sees it. The
// coordinator's part is played through its own tool, and so is each leader's that asks the coordinator (`team_run`).
// With `pictures` (capture.mjs --pictures) it takes its pictures of any build of the page, an earlier one too, and
// checks nothing that an earlier build doesn't have: the walk ends before a leader asks.
module.exports = async ({ ask, open, room, run, wait, check, shot, size, zoom, at, fits, fitsDialog, seeInDialog, click, type, button, labelled, field, says, row, radio, composer, sleep, THEMES, pictures }) => {
  const wide = [1440, 900];
  /** The app's usual window at 150% and 200%: what is left of it in CSS pixels is in the picture's name, as in short.cjs. */
  const ZOOMED = [
    [1440, 900, 1.5],
    [1440, 900, 2],
  ];
  const SIDE = ".team-side";
  const COORDINATOR = `${SIDE} [aria-label="Project coordinator"]`;
  const TURNS = `${SIDE} [aria-label="Project turns"]`;
  const NEEDS = `${SIDE} [aria-label="Needs you"]`;
  const TO = ".team-compose-to";
  /** The one session that leads nothing: the owner appoints it. */
  const FREE = "Docs and reviews";
  const sendable = () => run(`(()=>{const b=${button("Send", ".team-compose")};return Boolean(b)&&b.getAttribute("aria-disabled")!=="true"})()`);
  /** `see`: the part of the overview the picture is of, brought to the top of what scrolls. */
  const picture = async (label, theme, see, zoomed = false) => {
    await ask({ step: "sessions-heard", of: ["lead", "auth", "mobile", "docs"] });
    if (zoomed)
      for (const window of ZOOMED) {
        await at(window);
        await sleep(220);
        const opener = `document.querySelector('.team:not([data-side=open]) [aria-label^="Show the overview"]')`;
        if (await run(`Boolean(${opener})`)) await click(opener);
        await sleep(200);
        await run(`${see}?.scrollIntoView({ block: "start" }); void 0`);
        const file = `coordinator-${label}-${theme}-${Math.round(window[0] / window[2])}x${Math.round(window[1] / window[2])}`;
        await fits(file);
        await shot(file);
      }
    if (zoomed) await at([...wide, 1]);
    for (const at of [wide, [390, 800]]) {
      await size(at);
      await sleep(180);
      // In a narrow window the overview is opened over the conversation: that is where the coordinator is.
      const opener = `document.querySelector('.team:not([data-side=open]) [aria-label^="Show the overview"]')`;
      if (at[0] < 700 && (await run(`Boolean(${opener})`))) await click(opener);
      if (see) await run(`${see}?.scrollIntoView({ block: "start" }); void 0`);
      const file = `coordinator-${label}-${theme}-${at[0]}x${at[1]}`;
      await fits(file);
      await shot(file);
    }
    await size(wide);
    await sleep(180);
  };
  /**
   * The open dialog as it stands, with what was entered in it: in both themes, wide and narrow, and zoomed. The theme
   * is painted, not loaded: a load would close the dialog and lose the form. `see`: the part the picture is of.
   */
  const sheet = async (label, see, zoomed = true) => {
    // The walk is longer than a quiet session is taken to be open: something is heard of each, as of sessions at work.
    await ask({ step: "sessions-heard", of: ["lead", "auth", "mobile", "docs"] });
    for (const theme of THEMES) {
      await run(`document.documentElement.dataset.theme = ${JSON.stringify(theme)}; void 0`);
      for (const window of [[...wide, 1], [390, 800, 1], ...(zoomed ? ZOOMED : [])]) {
        await at(window);
        await sleep(220);
        // The dialog was opened from the overview. In a narrow window that is a panel over the conversation, and
        // what is opened from it is drawn only while it is shown: as the owner had it when they pressed the button.
        const opener = `document.querySelector('.team:not([data-side=open]) [aria-label^="Show the overview"]')`;
        // The page puts the panel away a moment after its window changes, later on a busy machine: so the dialog is
        // looked for again once its part is in place, and the panel opened again where it went.
        const drawn = `document.querySelector("dialog[open]")?.getBoundingClientRect().width > 0`;
        for (let again = 0; again < 4; again++) {
          for (let tries = 0; tries < 20 && !(await run(drawn)); tries++) {
            if (await run(`Boolean(${opener})`)) await click(opener);
            await sleep(120);
          }
          await sleep(200);
          if (see) await seeInDialog(see);
          await sleep(120);
          if (await run(drawn)) break;
        }
        // Named by what the window leaves in CSS pixels: 960x600 is the usual window at 150%, and 720x450 at 200%.
        const file = `coordinator-${label}-${theme}-${Math.round(window[0] / window[2])}x${Math.round(window[1] / window[2])}`;
        await fits(file);
        await fitsDialog(file);
        await shot(file);
      }
    }
    await run(`document.documentElement.dataset.theme = "light"; void 0`);
    await at([...wide, 1]);
    await sleep(180);
  };
  const runs = (streams) => ask({ step: "coordinator-runs", streams });
  const same = (a, b, what) => check(JSON.stringify(a) === JSON.stringify(b), `${what}: ${JSON.stringify(a)} became ${JSON.stringify(b)}`);

  await open({ web: "this", replies: true });

  // ---- one run at a time: the page says where a coordinator would be, and has the switch that comes first ----
  await ask({ step: "coordinator-one-run" });
  const ENABLE = "Enable independent workstreams";
  for (const theme of THEMES) {
    await room("", theme);
    await wait(button(ENABLE, SIDE), "the switch to independent workstreams");
    await picture("one-run", theme, pictures ? `${button(ENABLE, SIDE)}?.closest("section")` : `document.querySelector(${JSON.stringify(COORDINATOR)})`);
  }
  await room();
  if (!pictures) {
    await wait(says("This project has one run at a time.", COORDINATOR), "why nobody can coordinate yet");
    check(await run(`[...document.querySelectorAll(".team button")].filter((b) => b.textContent.trim() === ${JSON.stringify(ENABLE)}).length === 1`), "The switch is in the page more than once");
    check(!(await run(`Boolean(${button("Appoint coordinator")})`)), "A coordinator could be appointed where there is nothing to coordinate");
    await click(button(ENABLE, COORDINATOR));
    await wait(says("Each workstream needs its own leader", `${COORDINATOR} .ui-confirm`), "what switching needs");
    check((await ask({ step: "coordinator-mode" })) === "single", "The project was switched before the owner confirmed it");
    await click(button(ENABLE, `${COORDINATOR} .ui-confirm`));
    await wait(button("Appoint coordinator", COORDINATOR), "a coordinator can be appointed right where the switch was");
    check((await ask({ step: "coordinator-mode" })) === "workstreams", "The confirmed switch wasn't made");
  }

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

  // ---- in one workstream: who coordinates is said, and decided in the view of all of them ----
  if (!pictures) {
    await click(row("Checkout"));
    await wait(says("Nobody coordinates this project's workstreams.", COORDINATOR), "the coordinator's place in a workstream");
    await picture("in-workstream", "light", `document.querySelector(${JSON.stringify(COORDINATOR)})`);
    await click(button("See all workstreams", COORDINATOR));
    await wait(says("All Workstreams", ".team-main h1"), "all workstreams, from a workstream");
  }

  // ---- appointing one changes no run, leader or limit, and allows nothing the owner didn't tick ----
  const tick = (label) => `[...document.querySelectorAll("dialog[open] label")].find((el)=>el.textContent.trim().startsWith(${JSON.stringify(label)}))?.querySelector("input")`;
  const ticked = () => run(`[...document.querySelectorAll("dialog[open] input[type=checkbox]")].filter((el) => el.checked).length`);
  /** Whether the window can be sent: its button is there, and isn't off. */
  const SENDS = `(() => { const b = [...document.querySelectorAll("dialog[open] button")].find((x) => x.textContent.trim() === "Appoint"); return Boolean(b) && !b.disabled && b.getAttribute("aria-disabled") !== "true"; })()`;
  const READS = tick("Nothing: it reads and reports");
  const DECIDES = tick("What you allow below");
  await click(button("Appoint coordinator", COORDINATOR));
  await wait(says("changes no run, leader or turn limit", "dialog[open]"), "what appointing does and doesn't do");
  if (!pictures) {
    check((await run(`${DECIDES}?.checked && !${READS}?.checked`)) === true, "The window doesn't begin with what the owner allows");
    check((await ticked()) === 0, "Something is ticked before the owner ticked it");
    check(!(await run(SENDS)), "A coordinator could be appointed before anything was chosen");
  }
  await sheet("appoint", field("Session", "dialog[open]"));
  const offered = await run(`[...${field("Session", "dialog[open]")}.options].map((o)=>o.textContent)`);
  check(offered.some((o) => o.includes(FREE)) && !offered.some((o) => ["Auth", "Mobile", "Lead the login work"].some((leads) => o.includes(leads))), `A session that leads was offered as coordinator: ${offered.join(" | ")}`);
  await type(field("Session", "dialog[open]"), await run(`[...${field("Session", "dialog[open]")}.options].find((o)=>o.textContent.includes(${JSON.stringify(FREE)})).value`), "the free session");
  if (!pictures) {
    // Chosen, and nothing allowed yet: the window says what is missing, and can't be sent.
    await wait(says("Write the objective the coordinator works toward.", "dialog[open]"), "what is missing");
    check(!(await run(SENDS)), "A coordinator could be appointed with an authority that says nothing");
    await click(READS, "Nothing: it reads and reports");
    await wait(`!${tick("Move unused turns between runs")}`, "nothing to fill in for a coordinator that only reads");
    check(await run(SENDS), "A coordinator that only reads and reports couldn't be appointed");
    await sheet("appoint-reads", READS, false);
  }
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
  for (const label of ["Checkout", "Mobile app", "Help pages", "Move unused turns between runs", "Set which workstream goes first"]) await click(tick(label));
  check(await run(says("The project's total never grows. Only you raise a limit.", "dialog[open]")), "The form doesn't say that turns only move");
  // Being asked by leaders is a power like the others: offered, off until the owner ticks it, and said with what it doesn't do.
  const ASKING = "Be asked by workstream leaders";
  if (!pictures) {
    check((await run(`${tick(ASKING)}?.checked`)) === false, "The power to be asked by leaders isn't offered, or is ticked before the owner ticked it");
    check(await run(says("A request changes nothing by itself. It wakes the coordinator only for a run you let pay for that.", "dialog[open]")), "The form doesn't say that a leader's request changes nothing");
  }
  await sheet("authority-form", tick("Set which workstream goes first"));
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

  // ---- a workstream's leader may ask the coordinator, where the owner wrote that power (ADR 0012, "Asking the coordinator") ----
  /** The overview's section for what leaders asked, whether it is open or not, and what it says. */
  const ASKED = `[...document.querySelectorAll(${JSON.stringify(`${SIDE} details`)})].find((d) => d.querySelector("summary")?.textContent.includes("Asked by leaders"))`;
  const asked = (text) => `Boolean(${ASKED}?.textContent.includes(${JSON.stringify(text)}))`;
  /** One request's own lines, by its title. */
  const request = (title) => `[...(${ASKED}?.querySelectorAll("li") ?? [])].find((li) => li.textContent.includes(${JSON.stringify(title)}))`;
  const openAsked = async () => {
    await wait(ASKED, "Asked by leaders, in the overview");
    if (!(await run(`${ASKED}.open`))) await click(`${ASKED}.querySelector("summary")`, "Asked by leaders");
  };
  /** How many requests wait, as the section's own line says it. */
  const waitingFor = (n) => `${ASKED}?.querySelector("summary")?.textContent.replace("Asked by leaders", "").trim() === ${JSON.stringify(n ? `${n} waiting` : "None waiting")}`;
  const asks = (by, i, kind, words, id) => ask({ step: "coordinator-asks", by, stream: streams[i], kind, words, request: id });
  const told = async (by, i) => (await ask({ step: "coordinator-asked", by, stream: streams[i] })).requests.map((r) => r.state);
  const CHANGE = `[...document.querySelectorAll("dialog[open] summary")].find((s) => s.textContent.includes("Change what it may decide"))`;
  const allows = (line) => `[...document.querySelectorAll("dialog[open] .team-coordinator-allows li")].some((li) => li.textContent === ${JSON.stringify(line)})`;

  // The authority the owner wrote has two powers, and being asked isn't one: the form over it offers it, off.
  await click(button("Manage authority", COORDINATOR));
  await wait(says("Move unused turns between runs.", "dialog[open]"), "what the authority allows");
  if (pictures) await sheet("authority", null, false);
  await click(CHANGE, "Change what it may decide");
  await wait(tick("Set which workstream goes first"), "the form over the authority that stands");
  await sheet("authority-change", tick("Set which workstream goes first"));
  // An earlier build of the page has nothing of what follows.
  if (pictures) return;
  check((await run(`${tick(ASKING)}.checked`)) === false, "The form over an authority without the power shows it ticked");
  check(!(await run(allows(`${ASKING}.`))), "An authority without the power is said to allow being asked");
  // Without it nobody may be asked: the leader's own tool says so, nothing is recorded, and the page lists nothing.
  const unasked = await asks("auth", 0, "turns", "Checkout needs six more turns for the tax tables.", "walk-ask-refused");
  check(unasked.ok === false && unasked.code === "no-coordinator", `A leader could ask a coordinator that may not be asked: ${JSON.stringify(unasked)}`);
  check(!(await run(`Boolean(${ASKED})`)), "Asked by leaders is in the overview though nothing was asked");
  check((await ask({ step: "coordinator-view" })).requests.length === 0, "A refused request was recorded");
  // The owner ticks it, with the pointer on its own box, and saves: the authority's next revision says it.
  const moves = await runs(streams);
  await click(tick(ASKING), ASKING);
  await wait(`${tick(ASKING)}.checked`, "the power, ticked");
  await sheet("authority-asking", tick(ASKING));
  await click(button("Save authority", "dialog[open]"));
  await wait(`!document.querySelector("dialog[open]")`, "the authority is saved and the dialog closes");
  const asking = (await ask({ step: "coordinator-view" })).authority;
  same(Object.keys(asking.powers).sort(), ["attention", "priority", "turns"], "The powers after the owner ticked being asked");
  same(asking.scope.map((s) => s.workstream), streams, "Ticking a power changed the workstreams the authority covers");
  same(moves, await runs(streams), "Saving the authority changed a run");
  check(!(await run(`Boolean(${ASKED})`)), "Asked by leaders is in the overview before anybody asked");

  // A request arrives. It is the leader's own words under the page's title for it, it waits for the coordinator, and
  // it changes nothing: no run, no limit, and nothing new waits for the owner.
  const WANTS = "Checkout needs six more turns: the tax tables for two more countries came in.";
  const first = await asks("auth", 0, "turns", WANTS, "walk-ask-1");
  check(first.ok === true && first.state === "open", `The leader's request wasn't recorded: ${JSON.stringify(first)}`);
  await openAsked();
  await wait(asked("Asks for turns · Checkout"), "the request, in the page's own words");
  check(await run(waitingFor(1)), "The section doesn't say that one request waits");
  check(await run(`${request("Asks for turns · Checkout")}.textContent.includes("Waiting for the coordinator")`), "An open request doesn't say that it waits for the coordinator");
  check(await run(`${request("Asks for turns · Checkout")}.querySelector(".team-said figcaption")?.textContent === "Codex · Auth wrote"`), "The request doesn't say whose words it is");
  check(await run(`${request("Asks for turns · Checkout")}.querySelector(".team-said blockquote")?.textContent.trim() === ${JSON.stringify(WANTS)}`), "The request doesn't carry the leader's own words");
  same(moves, await runs(streams), "A leader's request changed a run");
  check(await run(says("Nothing needs you.", NEEDS)), "A request to the coordinator was put under what needs the owner");
  for (const theme of THEMES) {
    await room("", theme);
    await openAsked();
    await picture("asked-open", theme, ASKED);
  }
  await room();
  await openAsked();

  // Answered: the coordinator moved turns by its own act and says so. Its words are shown as its own, under the
  // leader's, and the request no longer waits. The answer moved nothing: the act did, inside the project's total.
  const SAYS = "I moved 2 unused turns from Mobile app to Checkout. The other four would have to come from the owner.";
  await ask({ step: "coordinator-answers", streams, asked: first.asked, from: 1, turns: 2, words: SAYS });
  await wait(`${request("Asks for turns · Checkout")}?.textContent.includes("Answered")`, "the answered request");
  check(await run(waitingFor(0)), "An answered request is still counted as waiting");
  check(await run(`(() => { const said = [...${request("Asks for turns · Checkout")}.querySelectorAll(".team-said")]; return said.length === 2 && said[1].querySelector("figcaption").textContent === "Claude Code · ${FREE} wrote" && said[1].querySelector("blockquote").textContent.trim() === ${JSON.stringify(SAYS)}; })()`), "The answer isn't shown as the coordinator's own words, after the leader's");
  const answered = await runs(streams);
  same(answered.runs.map((r) => r.turnLimit), [19, 21, 24], "The limits after the coordinator moved turns for the request");
  check(answered.total === moves.total, `Answering a request changed the project's total: ${moves.total} became ${answered.total}`);
  same(await told("auth", 0), ["answered"], "What the leader's own tool says of its request");

  // Taken back by the leader that asked, and a third that still waits.
  const second = await asks("mobile", 1, "order", "Mobile app should go before Help pages: the release notes quote its screens.", "walk-ask-2");
  await wait(asked("Asks for a place in the order · Mobile app"), "a second request");
  check(await run(waitingFor(1)), "The section doesn't count the request that waits");
  await ask({ step: "coordinator-takes-back", by: "mobile", stream: streams[1], asked: second.asked });
  await wait(`${request("Asks for a place in the order · Mobile app")}?.textContent.includes("Taken back by the leader")`, "the request its leader took back");
  check(await run(waitingFor(0)), "A request that was taken back is still counted as waiting");
  const third = await asks("lead", 2, "decision", "Should the help pages link to the old billing page until the new one ships?", "walk-ask-3");
  check(third.ok === true, `The third request wasn't recorded: ${JSON.stringify(third)}`);
  await wait(asked("Asks for a decision · Help pages"), "a third request");
  check(await run(`${request("Asks for a decision · Help pages")}.textContent.includes("Waiting for the coordinator")`), "The third request doesn't wait for the coordinator");
  same(answered, await runs(streams), "A request, or taking one back, changed a run");
  for (const theme of THEMES) {
    await room("", theme);
    await openAsked();
    await picture("asked", theme, ASKED);
  }
  await room();
  await openAsked();
  const stood = await runs(streams);

  // ---- what waking the coordinator came to: nothing is said of it until a run pays for it ----
  const WOKEN = `[...document.querySelectorAll(${JSON.stringify(`${SIDE} details`)})].find((d) => d.querySelector("summary")?.textContent.includes("Coordinator wake-ups"))`;
  const woken = (text) => `Boolean(${WOKEN}?.textContent.includes(${JSON.stringify(text)}))`;
  check(!(await run(`Boolean(${WOKEN})`)), "The page reports wake-ups of a coordinator that no run pays for");
  await ask({ step: "coordinator-woken", streams });
  const openWoken = async () => {
    await wait(WOKEN, "Coordinator wake-ups, in the overview");
    if (!(await run(`${WOKEN}.open`))) await click(`${WOKEN}.querySelector("summary")`, "Coordinator wake-ups");
  };
  for (const theme of THEMES) {
    await room("", theme);
    await openWoken();
    for (const text of [
      "In the last 24 hours the coordinator was woken 3 times, and leaders 1 time for its answers.",
      "Checkout: 2 of 5 used. 1 decision waits to be told. Its session is in a turn.",
      "Mobile app: 1 used, none allowed now.",
      "3 turns measured: 5.2K input, 148K cached input, 2.9K output tokens.",
      "1 turn not measured",
      "2 decisions needed no wake-up of their own: they went with another, or were read in a turn that was going on anyway.",
      "Coordinator woken for Checkout, about what a leader asks the coordinator and about a plan the coordinator may approve.",
      "Tokens not measured",
    ])
      check(await run(woken(text)), `The report of wake-ups doesn't say "${text}"`);
    await picture("woken", theme, WOKEN, true);
  }
  await room();
  await openAsked();

  // ---- withdrawing the authority and removing the coordinator change no run, and no draft goes anywhere by itself ----
  await click(button("Manage authority", COORDINATOR));
  await wait(says("Move unused turns between runs.", "dialog[open]"), "what the authority allows");
  check(await run(allows(`${ASKING}.`)), "The authority that stands doesn't say that the coordinator may be asked");
  await sheet("authority", null, false);
  await click(button("Withdraw authority", "dialog[open]"));
  await click(button("Withdraw", "dialog[open] .ui-confirm"));
  await wait(says("You withdrew the authority.", "dialog[open]"), "the authority is withdrawn");
  same(stood, await runs(streams), "Withdrawing the authority changed a run");
  // What was asked under it and still waited is over with it, and says so. What was settled stays as it was.
  await wait(`${request("Asks for a decision · Help pages")}?.textContent.includes("Over: the run ended, or the authority it was asked under did")`, "the request that lapsed with the authority");
  check(await run(`${request("Asks for turns · Checkout")}.textContent.includes("Answered")`), "Withdrawing the authority changed a request that was answered");
  check(await run(`${request("Asks for a place in the order · Mobile app")}.textContent.includes("Taken back by the leader")`), "Withdrawing the authority changed a request that was taken back");
  check(await run(waitingFor(0)), "A request that lapsed is still counted as waiting");
  same(await told("lead", 2), ["lapsed"], "What the leader's own tool says of the request that lapsed");
  const late = await asks("lead", 2, "decision", "And after the authority was withdrawn?", "walk-ask-4");
  check(late.ok === false && late.code === "no-coordinator", `A leader could ask under an authority the owner withdrew: ${JSON.stringify(late)}`);
  await click(button("Close", "dialog[open]"));
  await wait(`!document.querySelector("dialog[open]")`, "the dialog closed");
  for (const theme of THEMES) {
    await room("", theme);
    await openAsked();
    await picture("asked-lapsed", theme, ASKED);
  }
  await room();
  // The page was loaded again for those pictures, and a draft is the window's: it is begun again for the coordinator.
  await wait(says(FREE, TO), "all workstreams are still written to the coordinator");
  await type(composer, "Hold the release notes until the tax fixture is in.", "a message to the coordinator");
  check(await sendable(), "A coordinator without authority couldn't be written to");
  await click(button("Manage authority", COORDINATOR));
  await click(button("Remove coordinator…", "dialog[open]"));
  await wait(says("Workstream leaders, tasks and turn limits stay in place", "dialog[open] .ui-confirm"), "what removing leaves");
  await click(button("Remove", "dialog[open] .ui-confirm"));
  await wait(says("Workstreams run independently.", COORDINATOR), "no coordinator again");
  same(stood, await runs(streams), "Removing the coordinator changed a run");
  // The draft was begun for the coordinator. It stays, it is held, and it isn't moved to anybody else.
  check((await run(`${composer}.value`)) === "Hold the release notes until the tax fixture is in.", "Removing the coordinator lost the draft");
  check(!(await sendable()), "A draft for a coordinator that is gone could be sent");
  check(await run(says("Confirm the recipient again", ".team-compose")) || (await run(says("Choose", ".team-compose"))), "The held draft doesn't say what to do");
  for (const theme of THEMES) {
    await room("", theme);
    await wait(says("Workstreams run independently.", COORDINATOR), "no coordinator after a reload");
    await picture("removed", theme);
  }

  // ---- one window: who coordinates and what it may decide, chosen together and made together ----
  await room();
  await ask({ step: "sessions-heard", of: ["lead", "auth", "mobile", "docs"] });
  const last = await ask({ step: "coordinator-view" });
  const choose = async () => type(field("Session", "dialog[open]"), await run(`[...${field("Session", "dialog[open]")}.options].find((o)=>o.textContent.includes(${JSON.stringify(FREE)})).value`), "the free session");
  await click(button("Appoint coordinator", COORDINATOR));
  await wait(DECIDES, "the window that appoints a coordinator");
  check((await ticked()) === 0, "The authority of the coordinator before is ticked for the next one");
  check((await run(`${field("Objective", "dialog[open]")}.value`)) === "", "The objective of the coordinator before is written for the next one");
  // Who was ticked as a leader it may name, and is then chosen to coordinate, can't be both.
  await click(tick("Name and replace workstream leaders"), "Name and replace workstream leaders");
  // A session's box is called by its agent and its name.
  const leader = `[...document.querySelectorAll("dialog[open] label")].find((el)=>el.textContent.includes(${JSON.stringify(FREE)}))?.querySelector("input[type=checkbox]")`;
  await wait(leader, "the sessions it may name");
  await click(leader, FREE);
  await choose();
  await wait(`!${leader}`, "who coordinates isn't offered as a leader it may name");
  await click(tick("Name and replace workstream leaders"), "Name and replace workstream leaders");
  await type(field("Objective", "dialog[open]"), "Keep the three workstreams moving toward Friday's release.", "objective");
  for (const label of ["Checkout", "Help pages", "Move unused turns between runs"]) await click(tick(label), label);
  await wait(SENDS, "the window can be sent");
  await sheet("appoint-filled", field("Objective", "dialog[open]"));
  await sheet("appoint-may", tick("Move unused turns between runs"), false);
  // One press, one request: both are in it.
  await run(`(() => { const real = window.fetch; window.posts = []; window.fetch = (input, init = {}) => { if ((init.method ?? "GET") === "POST" && /working-state/.test(String(input))) window.posts.push(JSON.parse(init.body).action); return real(input, init); }; })()`);
  await click(button("Appoint", "dialog[open]"));
  await wait(`!document.querySelector("dialog[open]")`, "the coordinator is appointed and the dialog closes");
  same(await run("window.posts"), ["appoint"], "The requests that appointed a coordinator with its authority");
  await wait(says(FREE, COORDINATOR), "the coordinator appointed with its authority");
  await wait(says("0 of 40 acts used", COORDINATOR), "its authority stands at once");
  const both = await ask({ step: "coordinator-view" });
  check(both.stands && both.authority.designation === both.coordinator.designation, "The authority isn't of the coordinator appointed with it");
  same(Object.keys(both.authority.powers), ["turns"], "The powers the owner ticked");
  same(both.authority.scope.map((s) => s.workstream), [streams[0], streams[2]], "The workstreams the owner ticked");
  check(both.authority.revision === last.authority.revision + 1, "The new authority isn't the next one");
  same(stood, await runs(streams), "Appointing a coordinator with an authority changed a run");
  for (const theme of THEMES) {
    await room("", theme);
    await wait(says("0 of 40 acts used", COORDINATOR), "the coordinator after a reload");
    await picture("appointed", theme);
  }

  // ---- in a browser: an authority is the desktop app's to write, and a coordinator that reads can be appointed ----
  await room();
  await click(button("Manage authority", COORDINATOR));
  await click(button("Remove coordinator…", "dialog[open]"));
  await click(button("Remove", "dialog[open] .ui-confirm"));
  await wait(button("Appoint coordinator", COORDINATOR), "no coordinator again");
  // This window is the desktop app's. What the engine tells a browser page is put in its place, in what it reads.
  await run(`(() => { const real = window.fetch; window.fetch = async (input, init = {}) => { const r = await real(input, init); if ((init.method ?? "GET") !== "GET" || !String(input).includes("/working-state/coordination?")) return r; return new Response(JSON.stringify({ ...(await r.json()), canGrant: false }), { status: r.status, headers: r.headers }); }; window.told = false; const seen = window.fetch; window.fetch = async (input, init) => { const r = await seen(input, init); if (String(input).includes("/working-state/coordination?")) window.told = true; return r; }; })()`);
  await ask({ step: "sessions-heard", of: ["lead", "auth", "mobile", "docs"] });
  await wait("window.told", "what a browser page is told");
  await click(button("Appoint coordinator", COORDINATOR));
  await wait(says("An authority is written in the Agent Connector desktop app.", "dialog[open]"), "where an authority is written");
  check((await run(`${DECIDES}.disabled && ${READS}.checked`)) === true, "A browser page offers to write an authority");
  check(!(await run(`Boolean(${tick("Move unused turns between runs")})`)), "A browser page shows an authority it can't write");
  await choose();
  await sheet("appoint-browser", DECIDES, false);
  await click(button("Appoint", "dialog[open]"));
  await wait(says("No authority", COORDINATOR), "a coordinator that reads and reports, appointed in a browser");
  same(stood, await runs(streams), "Appointing a coordinator in a browser changed a run");

  // ---- what is written for one coordinator is never saved for the one that came after it ----
  await room();
  const WRITTEN = "Written for the coordinator that was.";
  const WRITES = SENDS.replace('"Appoint"', '"Write authority"');
  await click(button("Manage authority", COORDINATOR));
  await wait(field("Objective", "dialog[open]"), "the authority form");
  await type(field("Objective", "dialog[open]"), WRITTEN, "objective");
  for (const label of ["Checkout", "Move unused turns between runs"]) await click(tick(label), label);
  await wait(WRITES, "the authority could be written");
  await ask({ step: "sessions-heard", of: ["lead", "auth", "mobile", "docs"] });
  await ask({ step: "coordinator-replaced-elsewhere" });
  await wait(says("The coordinator changed since you opened this. Close this window and open it again.", "dialog[open]"), "another coordinator is said to be there");
  check(!(await run(WRITES)), "An authority written for one coordinator could be saved for the next");
  check((await run(`${field("Objective", "dialog[open]")}.value`)) === WRITTEN, "What was written is gone without a word");
  await sheet("authority-moved", field("Objective", "dialog[open]"), false);
  check(!(await ask({ step: "coordinator-view" })).stands, "An authority stands that nobody wrote");
  await click(button("Cancel", "dialog[open]"));
  await click(button("Manage authority", COORDINATOR));
  await wait(field("Objective", "dialog[open]"), "the form for the coordinator there is");
  check((await run(`${field("Objective", "dialog[open]")}.value`)) === "", "What was written for the one before is in the form of the next");
};
