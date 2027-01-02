// What a run may do without asking, in the Team room (docs/team-autonomy.md). Run with capture.mjs --only room
// --room autonomy. Every request goes to the private, synthetic engine: three workstreams with their own leaders and
// runs, and one free session. The walk is in the run of one workstream, since only such a run has the terms for
// handing it on. The owner's part is pressed in the page: this window is the desktop app's, as the engine sees it,
// and only that may allow anything. What the sessions and the clock do is played on the engine (capture.mjs).
//
// It follows the policy form with its newer terms (who leads after the listed sessions, handing a workstream's run
// on, and review rounds the leader manages), set with the pointer and with the keyboard, saved, and read back in what
// the page says is allowed; a save the page refuses and one the engine refuses; what the page says of a session that
// couldn't lead, in the form and where a leader is changed; and a handoff that waits.
//
// With `pictures` (capture.mjs --pictures) it takes its pictures of any build of the page, an earlier one too, and
// checks nothing that an earlier build doesn't have: it ends once a policy stands and the form is open over it.
module.exports = async ({ ask, open, room, run, wait, focused, check, shot, at, tap, insert, mouse, fits, fitsDialog, seeInDialog, pressable, click, type, button, labelled, field, says, row, sleep, THEMES, pictures }) => {
  const WIDE = [1440, 900, 1];
  const NARROW = [390, 800, 1];
  /** The app's usual window at 150% and 200%: what is left of it in CSS pixels is in the picture's name, as in short.cjs. */
  const ZOOMED = [
    [1440, 900, 1.5],
    [1440, 900, 2],
  ];
  const SIDE = ".team-side";
  const WORKSTREAM = "Checkout";
  const LEADS = "Codex · Auth";
  const ELSEWHERE = "Claude Code · Lead the login work";
  const ALSO = "Codex · Mobile";
  const FREE = "Claude Code · Docs and reviews";

  // ---- the section and its parts ----
  /** The overview's section for what the run may do without asking. */
  const SECTION = `[...document.querySelectorAll(${JSON.stringify(`${SIDE} details`)})].find((d) => d.querySelector(":scope > summary")?.textContent.includes("Without asking"))`;
  const summary = (text) => `[...(${SECTION}?.querySelectorAll("summary") ?? [])].find((s) => s.textContent.includes(${JSON.stringify(text)}))`;
  const section = (text) => `Boolean(${SECTION}?.textContent.includes(${JSON.stringify(text)}))`;
  /** A box of the form by its own label, without the help under it. The second of two lists with the same sessions is `nth` 1. */
  const box = (label, nth = 0) =>
    `[...(${SECTION}?.querySelectorAll("label.ui-checkbox") ?? [])].filter((l) => l.querySelector(":scope > span")?.firstChild?.textContent.trim() === ${JSON.stringify(label)})[${nth}]?.querySelector("input")`;
  const number = (label) => field(label, SIDE);
  /** A line of the section that is exactly this: what the page says is allowed is read whole, never by a part of it. */
  const line = (text) => `[...(${SECTION}?.querySelectorAll("p") ?? [])].some((p) => p.textContent.trim() === ${JSON.stringify(text)})`;
  /** The paragraph that begins a part of the form. */
  const para = (text) => `[...(${SECTION}?.querySelectorAll("p") ?? [])].find((p) => p.textContent.includes(${JSON.stringify(text)}))`;
  const notice = (tone) => `${SECTION}?.querySelector(${JSON.stringify(`.ui-notice--${tone}`)})`;
  /** What is said under a choice of who leads, with its tone, inside `inside`. */
  const canLead = (inside) =>
    `[...(${inside}?.querySelectorAll(".ui-field-message") ?? [])].map((m) => ({ tone: m.classList.contains("ui-field-message--warning") ? "warning" : m.classList.contains("ui-field-message--info") ? "info" : "danger", text: m.textContent.trim() }))`;
  /** What has the keyboard's focus, by its label. */
  const hasFocus = () => run(`(() => { const el = document.activeElement; const l = el?.labels?.[0]; return l ? (l.querySelector(":scope > span")?.firstChild?.textContent ?? l.textContent).trim() : String(el?.tagName); })()`);
  const SAVE = (text) => `[...(${SECTION}?.querySelectorAll("button") ?? [])].find((b) => b.textContent.trim() === ${JSON.stringify(text)})`;

  const same = (a, b, what) => check(JSON.stringify(a) === JSON.stringify(b), `${what}: ${JSON.stringify(a)}, not ${JSON.stringify(b)}`);
  /** The sessions that are closed now, by what the walk played. */
  const away = new Set();
  const opener = `document.querySelector('.team:not([data-side=open]) [aria-label^="Show the overview"]')`;
  /**
   * The page as it stands, with what was entered in it: in both themes, wide and narrow, and with `zoomed` at 150%
   * and 200% too. The theme is painted, not loaded: a load would lose the form. `see`: the part the picture is of,
   * brought to where `block` says in what scrolls. `dialog`: the picture is of the open dialog.
   */
  const pictured = async (label, see, { zoomed = false, block = "start", dialog = false } = {}) => {
    // The sessions that are open stay so, however long the walk has taken by now.
    await ask({ step: "sessions-heard", of: ["lead", "mobile", "docs", "auth"].filter((p) => !away.has(p)) });
    await sleep(250);
    for (const theme of THEMES) {
      await run(`document.documentElement.dataset.theme = ${JSON.stringify(theme)}; void 0`);
      for (const window of [WIDE, NARROW, ...(zoomed ? ZOOMED : [])]) {
        await at(window);
        await sleep(220);
        // Where the window is narrow the overview is a panel over the conversation: it is opened, as the owner has it.
        // The page puts the panel away a moment after its window changes, later on a busy machine: so it is looked
        // for again once the part is in place, and opened again where it went.
        const drawn = dialog ? `document.querySelector("dialog[open]")?.getBoundingClientRect().width > 0` : `${SECTION}?.getBoundingClientRect().width > 0`;
        for (let again = 0; again < 4; again++) {
          for (let tries = 0; tries < 20 && !(await run(drawn)); tries++) {
            if (await run(`Boolean(${opener})`)) await click(opener);
            await sleep(120);
          }
          await sleep(200);
          if (see && dialog) await seeInDialog(see);
          else if (see) await run(`${see}?.scrollIntoView({ block: ${JSON.stringify(block)} }); void 0`);
          await sleep(150);
          if (await run(drawn)) break;
        }
        // Named by what the window leaves in CSS pixels: 960x600 is the usual window at 150%, and 720x450 at 200%.
        const file = `autonomy-${label}-${theme}-${Math.round(window[0] / window[2])}x${Math.round(window[1] / window[2])}`;
        await fits(file);
        if (dialog) await fitsDialog(file);
        // What the picture is of can be seen in it: a part that is cut off below the window shows nothing.
        if (see) check(await run(`(() => { const r = ${see}?.getBoundingClientRect(); return Boolean(r) && r.width > 0 && r.top >= -1 && r.top < innerHeight - 8; })()`), `${file}: what the picture is of isn't in it`);
        await shot(file);
      }
    }
    await run(`document.documentElement.dataset.theme = "light"; void 0`);
    await at(WIDE);
    await sleep(200);
  };
  /** The form, open: it stays as the owner left it when what it is over changes, so it is pressed only where it is shut. */
  const openForm = async (text) => {
    await wait(summary(text), text);
    if (!(await run(`${summary(text)}.parentElement.open`))) await click(summary(text), text);
    await wait(`${summary(text)}.parentElement.open`, `${text}, open`);
  };
  const view = async (run) => ask({ step: "autonomy-view", run });
  /** The engine's own reading again, in the page. */
  const refresh = async () => {
    await click(SAVE("Refresh"), "Refresh");
    await sleep(350);
    await wait(`!${SAVE("Refresh")}?.disabled`, "the section read again");
  };

  await open({ web: "this" });
  const streams = await ask({ step: "coordinator-begin" });
  const keys = await ask({ step: "autonomy-keys" });
  const { runs } = await ask({ step: "coordinator-runs", streams });
  const RUN = runs[0].id;
  await room();
  await click(row(WORKSTREAM));
  await wait(says(WORKSTREAM, ".team-main h1"), "the workstream");
  await wait(SECTION, "Without asking, in the workstream's overview");

  // ---- nothing is allowed until the owner allows it ----
  await click(summary("Without asking"), "Without asking");
  await wait(section("Nothing is allowed without asking."), "nothing is allowed");
  check((await view(RUN)).policy === null, "A policy stood before the owner allowed anything");
  await pictured("off", summary("Without asking"));

  // ---- the form, opened on nothing ----
  await openForm("Allow for a night");
  await wait(number("For"), "the form");
  // By the words an earlier build has too: it didn't say yet that the order counts.
  const STANDBY = para("May lead if the leader is gone");
  const FAMILIAR = "Then a session that knows the run's work";
  const HAND_ON = "This workstream's run may be handed on";
  const END_OPEN = "Also when the leader has open offers or undecided reviews";
  const ROUNDS = "Let the leader manage review rounds";
  const HOLD = "Hold a task after";
  const WAKE = "Wake the project's coordinator for this run";
  const MOST = "Wake it, at most";
  if (!pictures) {
    // Each newer term is offered, off, and says in plain words what it does and doesn't do.
    for (const label of [FAMILIAR, HAND_ON, END_OPEN, ROUNDS, WAKE]) check((await run(`${box(label)}?.checked`)) === false, `"${label}" isn't offered, or is ticked before the owner ticked it`);
    check(await run(`${box(END_OPEN)}.disabled`), "What a handoff may end can be ticked before the handoff is allowed");
    check(!(await run(`Boolean(${number(HOLD)})`)), "The number of rounds is asked before the owner lets the leader manage them");
    check(await run(section("No session is created: with nobody left, the run waits for you.")), "The form doesn't say that no session is created to lead");
    check(await run(section("for this workstream (")) && (await run(section("and the gone leader's role for it ends."))), "The form doesn't name the role a handoff gives, or say that the gone leader's ends");
    check(!(await run(`Boolean(${number(MOST)})`)), "The number of wake-ups is asked before the owner lets the run pay for any");
    check(await run(section("Each wake-up uses one of this run's turns.")), "The form doesn't say whose turns waking the coordinator uses");
    check(await run(section("Off, two change requests in a row wait for you.")), "The form doesn't say what stays the owner's while the leader doesn't manage rounds");
    // The session that leads this run isn't offered as its own stand-in, and the others are, in both lists.
    check(!(await run(`Boolean(${box(LEADS)})`)), "The run's own leader is offered as its stand-in");
    for (const name of [ELSEWHERE, FREE]) check(await run(`Boolean(${box(name, 1)})`), `${name} isn't offered to stand by`);
  }
  await pictured("form-empty", STANDBY, { zoomed: true });

  // ---- an earlier build has the form and what it allows, and nothing of what follows ----
  if (pictures) {
    await click(box(ELSEWHERE, 1), "a session to stand by");
    await click(SAVE("Allow"), "Allow");
    await wait(section("Allowed until"), "what the owner allowed");
    await pictured("allowed", summary("Without asking"));
    await openForm("Change what is allowed");
    await wait(section("Leave empty to keep the end at"), "the form over what stands");
    await pictured("form-standing", STANDBY, { zoomed: true });
    return;
  }

  // ---- each term, set through the page's own controls: with the pointer, then with the keyboard ----
  await focused();
  // The pointer, where the box is drawn: a session to stand by, and after it one that knows the run's work.
  await run(`${box(ELSEWHERE, 1)}.scrollIntoView({ block: "center" }); void 0`);
  await mouse(box(ELSEWHERE, 1));
  check(await run(`${box(ELSEWHERE, 1)}.checked`), "The pointer didn't tick the session to stand by");
  await run(`${box(FAMILIAR)}.scrollIntoView({ block: "center" }); void 0`);
  await mouse(box(FAMILIAR));
  check(await run(`${box(FAMILIAR)}.checked`), "The pointer didn't tick the box for a session that knows the work");
  same(await hasFocus(), FAMILIAR, "What has the focus after the pointer ticked a box");
  // The keyboard from there: Tab goes on in the order the form reads, and Space ticks.
  await tap("Tab");
  same(await hasFocus(), HAND_ON, "Tab from the box before it");
  await tap("Space", " ");
  check(await run(`${box(HAND_ON)}.checked`), "Space didn't allow handing the run on");
  check(!(await run(`${box(END_OPEN)}.disabled`)), "What a handoff may end can't be ticked once the handoff is allowed");
  await tap("Tab");
  same(await hasFocus(), END_OPEN, "Tab from the handoff");
  await tap("Space", " ");
  check(await run(`${box(END_OPEN)}.checked`), "Space didn't tick what a handoff may end");
  await tap("Tab");
  same(await hasFocus(), ROUNDS, "Tab from what a handoff may end");
  await tap("Space", " ");
  check(await run(`${box(ROUNDS)}.checked`), "Space didn't let the leader manage review rounds");
  await wait(number(HOLD), "the number of rounds, once the leader manages them");
  check((await run(`${number(HOLD)}.value`)) === "2", "The number of rounds doesn't begin at the engine's least");
  await tap("Tab");
  same(await hasFocus(), HOLD, "Tab from the box for review rounds");
  await run(`document.activeElement.select(); void 0`);
  await insert("3");
  check((await run(`${number(HOLD)}.value`)) === "3", "The keyboard didn't enter the number of rounds");
  // The field says what it counts and what it takes, to a screen reader too.
  check(await run(`(() => { const el = ${number(HOLD)}; return (el.getAttribute("aria-describedby") ?? "").split(" ").map((id) => document.getElementById(id)?.textContent ?? "").join(" | "); })()`).then((said) => said.includes("rounds") && said.includes("2–5") && said.includes("no finding was closed")), "The number of rounds isn't described by its unit, its range and its help");
  // Then the coordinator, with its own number.
  await tap("Tab");
  same(await hasFocus(), WAKE, "Tab from the number of rounds");
  await tap("Space", " ");
  await wait(number(MOST), "the number of wake-ups, once the run pays for them");
  check((await run(`${number(MOST)}.value`)) === "5", "The number of wake-ups doesn't begin at the engine's own");
  await tap("Tab");
  same(await hasFocus(), MOST, "Tab from the box for the coordinator");
  await run(`document.activeElement.select(); void 0`);
  await insert("21");
  check(await run(section("Allow 1 to 20 wake-ups of the coordinator.")), "A number the engine refuses isn't said to be one");
  check(await run(`${SAVE("Allow")}.disabled`), "A number the engine refuses can be saved");
  await run(`document.activeElement.select(); void 0`);
  await insert("3");
  check(!(await run(`${SAVE("Allow")}.disabled`)), "A number the engine takes can't be saved");
  // Taking the handoff back takes what it may end with it, and that can't be ticked alone.
  await run(`${box(HAND_ON)}.scrollIntoView({ block: "center" }); void 0`);
  await mouse(box(HAND_ON));
  check(!(await run(`${box(HAND_ON)}.checked`)) && !(await run(`${box(END_OPEN)}.checked`)) && (await run(`${box(END_OPEN)}.disabled`)), "Unticking the handoff left what it may end ticked, or free to tick");
  await mouse(box(HAND_ON));
  await mouse(box(END_OPEN));
  check((await run(`${box(HAND_ON)}.checked`)) && (await run(`${box(END_OPEN)}.checked`)), "The pointer didn't tick the handoff and what it may end again");
  await pictured("form-succession", box(FAMILIAR), { zoomed: true, block: "center" });
  await pictured("form-rounds", box(ROUNDS), { zoomed: true, block: "center" });
  await pictured("form-wakes", box(WAKE), { zoomed: true, block: "center" });
  // Nothing of it is the engine's until it is saved.
  check((await view(RUN)).policy === null, "A policy was written before the owner pressed Allow");

  // ---- saved, and read back in what the page says is allowed ----
  await click(SAVE("Allow"), "Allow");
  await wait(section("Allowed until"), "what the owner allowed");
  const first = (await view(RUN)).policy;
  same(first.standby, [keys.lead], "The sessions that stand by, as the engine holds them");
  same(first.succession, "familiar", "Who leads after them, as the engine holds it");
  same({ endOpen: first.workstreamHandoff?.endOpen, role: Boolean(first.workstreamHandoff?.role) }, { endOpen: true, role: true }, "The handoff of this workstream's run, as the engine holds it");
  same(first.reviewRounds, 3, "The review rounds, as the engine holds them");
  same(first.coordinatorWakes, 3, "The wake-ups of the coordinator, as the engine holds them");
  check(await run(line("The project's coordinator is woken for this run when something waits for its decision: at most 3 times, each for one of this run's turns.")), "What is allowed doesn't say that the coordinator is woken, and on whose turns");
  check(await run(line(`If the leader is gone, leading passes to: ${ELSEWHERE}, then to a session that knows the run's work.`)), "What is allowed doesn't say who leads after the listed session");
  check(await run(section("Its successor leads this workstream as")) && (await run(section("and the gone leader's role for it ends. The offers and undecided reviews open under that leader end with it."))), "What is allowed doesn't say what a handoff gives and ends");
  check(await run(line("The leader manages review rounds. After 3 in a row without progress a task is held, and the leader may ask an arbiter.")), "What is allowed doesn't say after how many rounds a task is held");
  check(!(await run(section("Two change requests in a row wait for you."))), "What is allowed still says that change requests wait for the owner");
  await pictured("allowed", summary("Without asking"));

  // ---- the form over what stands shows everything it says, so that changing one thing changes nothing else ----
  await openForm("Change what is allowed");
  await wait(section("Leave empty to keep the end at"), "the form over what stands");
  for (const label of [FAMILIAR, HAND_ON, END_OPEN, ROUNDS, WAKE]) check(await run(`${box(label)}.checked`), `"${label}" isn't ticked in the form over a policy that has it`);
  check((await run(`${number(HOLD)}.value`)) === "3", "The form over the policy doesn't show its number of rounds");
  check((await run(`${number(MOST)}.value`)) === "3", "The form over the policy doesn't show its number of wake-ups");
  check(await run(`${box(ELSEWHERE, 1)}.checked`), "The form over the policy doesn't show the session that stands by");
  await pictured("form-standing", STANDBY, { zoomed: true });

  // ---- who can lead, where a session is ticked to stand by: what it lacks, or what can't be told ----
  const FORM = `${summary("Change what is allowed")}?.parentElement`;
  // One that leads another workstream couldn't lead this one now, and nobody else could: no client reported its tools.
  await wait(`${canLead(FORM)}.some((m) => m.text.startsWith(${JSON.stringify(`${ELSEWHERE} couldn't lead this now.`)}))`, "what the session that stands by lacks");
  const busy = "It has work in another run, or a handoff that isn't settled.";
  same(await run(canLead(FORM)), [{ tone: "warning", text: `${ELSEWHERE} couldn't lead this now. ${busy} No other session in this project could lead now.` }], "What is said of a session that leads elsewhere");
  // A free session whose client reported nothing: that can't be told, and is a note, not a warning.
  await run(`${box(FREE, 1)}.scrollIntoView({ block: "center" }); void 0`);
  await mouse(box(FREE, 1));
  await wait(`${canLead(FORM)}.length === 2`, "what is said of the free session");
  const untold = (await run(canLead(FORM)))[1];
  check(untold.tone === "info" && untold.text.startsWith(`Agent Connector can't tell whether ${FREE} could lead this now. `) && untold.text.includes("Its client hasn't reported the tool list as it is now") && untold.text.endsWith("No other session in this project could lead now."), `What is said of a session whose client reported nothing: ${JSON.stringify(untold)}`);
  await pictured("standby-lacks", STANDBY, { zoomed: true });

  // ---- the same where a leader is changed: the owner is told before they name it, and may name it still ----
  const LEADER = `document.querySelector(${JSON.stringify(`${SIDE} section[aria-label="Leader"]`)})`;
  const DIALOG = `document.querySelector("dialog[open]")`;
  const CHOICE = field("Change leader", "dialog[open]");
  const choose = async (name) => type(CHOICE, await run(`[...${CHOICE}.options].find((o) => o.textContent.includes(${JSON.stringify(name.split(" · ")[1])}))?.value`), name);
  /** What is said of the session chosen, apart from what the dialog says of every choice. */
  const saidOf = (name) => `${canLead(DIALOG)}.filter((m) => m.text.includes(${JSON.stringify(`${name} could`)}) || m.text.includes(${JSON.stringify(`${name} couldn't`)}))`;
  await click(`[...${LEADER}.querySelectorAll("button")].find((b) => b.textContent.trim() === "Change leader")`, "Change leader");
  await wait(CHOICE, "the choice of a leader");
  await choose(FREE);
  await wait(`${saidOf(FREE)}.length === 1`, "what can't be told of the free session");
  same((await run(saidOf(FREE)))[0], untold, "What the dialog says of the session, and what the form said of it");
  check(await pressable(button("Review leader change", "dialog[open]")), "A session of which something can't be told can't be named: that is the owner's to decide");
  await pictured("leader-untold", `${DIALOG}.querySelector(".ui-field-message")`, { zoomed: true, block: "center", dialog: true });
  await click(labelled("Close", "dialog[open]"), "Close");
  await wait(`!${DIALOG}`, "the dialog closed");

  // The free session's client reports its tools and the session calls the engine: now it could lead, and is named
  // as the one that could where another couldn't.
  await ask({ step: "autonomy-reports", by: "docs" });
  // A reading is of the moment it was asked: each box is ticked again, as an owner who came back to the form would.
  for (const name of [FREE, ELSEWHERE]) {
    await run(`${box(name, 1)}.scrollIntoView({ block: "center" }); void 0`);
    await mouse(box(name, 1));
  }
  await wait(`${canLead(FORM)}.length === 0`, "nothing is said with no session ticked");
  for (const name of [ELSEWHERE, FREE]) {
    await run(`${box(name, 1)}.scrollIntoView({ block: "center" }); void 0`);
    await mouse(box(name, 1));
  }
  await wait(`${canLead(FORM)}.some((m) => m.text.endsWith(${JSON.stringify(`Could lead now: ${FREE}.`)}))`, "who could lead instead");
  await sleep(400);
  // Nothing is said of the one that meets everything.
  same(await run(canLead(FORM)), [{ tone: "warning", text: `${ELSEWHERE} couldn't lead this now. ${busy} Could lead now: ${FREE}.` }], "What is said once another session could lead");
  await pictured("standby-instead", STANDBY, { zoomed: true });
  await click(`[...${LEADER}.querySelectorAll("button")].find((b) => b.textContent.trim() === "Change leader")`, "Change leader");
  await wait(CHOICE, "the choice of a leader");
  await choose(ELSEWHERE);
  await wait(`${saidOf(ELSEWHERE)}.length === 1`, "what the session that leads elsewhere lacks");
  same((await run(saidOf(ELSEWHERE)))[0], { tone: "warning", text: `${ELSEWHERE} couldn't lead this now. ${busy} Could lead now: ${FREE}.` }, "What the dialog says of a session that leads elsewhere");
  await pictured("leader-lacks", `${DIALOG}.querySelector(".ui-field-message")`, { zoomed: true, block: "center", dialog: true });
  await choose(FREE);
  await sleep(600);
  same(await run(saidOf(FREE)), [], "What the dialog says of a session that meets everything");
  await click(labelled("Close", "dialog[open]"), "Close");
  await wait(`!${DIALOG}`, "the dialog closed");
  // Nothing of this was saved: the free session isn't to stand by in what follows.
  await run(`${box(FREE, 1)}.scrollIntoView({ block: "center" }); void 0`);
  await mouse(box(FREE, 1));
  check(!(await run(`${box(FREE, 1)}.checked`)), "The free session is still ticked to stand by");
  same((await view(RUN)).policy.revision, first.revision, "Reading who could lead wrote a policy");

  // ---- a save the page refuses: a number the engine wouldn't take is said before anything is sent ----
  const CHANGE = SAVE("Change");
  await run(`${number(HOLD)}.focus(); ${number(HOLD)}.select(); void 0`);
  await insert("9");
  const REFUSED = "Hold a task after 2 to 5 review rounds without progress.";
  await wait(`${notice("warning")}?.textContent.includes(${JSON.stringify(REFUSED)})`, "why it can't be saved");
  check(await run(`${CHANGE}.disabled`), "A number of rounds the engine wouldn't take can be sent");
  await pictured("form-refused", notice("warning"), { zoomed: true, block: "center" });
  // The engine refuses the same by itself, whoever asks: nothing is written.
  const tooMany = await ask({ step: "autonomy-writes", run: RUN, change: { reviewRounds: 9 } });
  check(tooMany.refused === "invalid", `The engine took 9 review rounds: ${JSON.stringify(tooMany)}`);
  same((await view(RUN)).policy.revision, first.revision, "A refused write changed the policy");
  // A number it takes, and one box less, with the keyboard: the warning goes, and it is saved as one change.
  await run(`${number(HOLD)}.focus(); ${number(HOLD)}.select(); void 0`);
  await insert("4");
  await wait(`!${notice("warning")}`, "the warning gone with the number");
  await run(`${box(END_OPEN)}.focus(); void 0`);
  await tap("Space", " ");
  check(!(await run(`${box(END_OPEN)}.checked`)), "Space didn't untick what a handoff may end");
  check(!(await run(`${CHANGE}.disabled`)), "A form the engine would take can't be sent");
  await click(CHANGE, "Change");
  await wait(line("The leader manages review rounds. After 4 in a row without progress a task is held, and the leader may ask an arbiter."), "the change, in what is allowed");
  check(await run(section("While offers or undecided reviews are open under that leader, the run waits for you instead.")), "What is allowed doesn't say that open offers and reviews hold a handoff");
  const second = (await view(RUN)).policy;
  same([second.revision, second.reviewRounds, second.workstreamHandoff?.endOpen, second.succession, second.standby, second.until], [first.revision + 1, 4, false, "familiar", [keys.lead], first.until], "The change, as the engine holds it: one revision on, the same end, nothing else changed");

  // ---- a save the engine refuses: the policy changed elsewhere since the page showed it ----
  await openForm("Change what is allowed");
  await wait(number(HOLD), "the form over what stands");
  const elsewhere = await ask({ step: "autonomy-writes", run: RUN, change: { actsMax: 30 } });
  same(elsewhere.revision, second.revision + 1, "The policy another window wrote");
  await run(`${number(HOLD)}.focus(); ${number(HOLD)}.select(); void 0`);
  await insert("5");
  await click(CHANGE, "Change");
  const STALE = "The policy changed since the page showed it. Read it again.";
  await wait(`${notice("danger")}?.textContent.includes(${JSON.stringify(STALE)})`, "the engine's refusal, in the page");
  const kept = (await view(RUN)).policy;
  same([kept.revision, kept.reviewRounds, kept.actsMax], [elsewhere.revision, 4, 30], "The policy after the engine refused a write made over an earlier one");
  await pictured("refused-stale", summary("Without asking"), { zoomed: true });
  // Read again, the page shows what stands, and the refusal is gone with the form it was for.
  await refresh();
  await wait(line("A session counts as gone after 10 minutes. At most 30 steps are taken without asking."), "what stands, read again");
  check(!(await run(`Boolean(${notice("danger")})`)), "The refusal is still shown after the page read the policy again");
  check((await run(`${number(HOLD)}.value`)) === "4", "The form still shows what the engine refused");

  // ---- a handoff that waits: the leader is gone, and the page says where it stands and why nobody is named ----
  // Two sessions stand by, in the owner's order: each leads another workstream, so neither could lead this one.
  const listed = await ask({ step: "autonomy-writes", run: RUN, change: { standby: [keys.lead, keys.mobile] } });
  check(listed.revision === elsewhere.revision + 1, `A second session to stand by wasn't written: ${JSON.stringify(listed)}`);
  await refresh();
  await wait(line(`If the leader is gone, leading passes to: ${ELSEWHERE}, ${ALSO}, then to a session that knows the run's work.`), "both sessions that stand by, in their order");
  const before = await ask({ step: "coordinator-runs", streams });
  away.add("auth");
  const gone = await ask({ step: "autonomy-gone", by: "auth", run: RUN });
  check(gone.handoff?.state === "grace", `The engine doesn't wait out the time the owner set for a leader that is gone: ${JSON.stringify(gone)}`);
  await refresh();
  await wait(`${notice("info")}?.textContent.includes(${JSON.stringify(`${LEADS} leads and has been gone since`)})`, "a leader that is gone, while the time the owner set runs");
  check(await run(`${notice("info")}.textContent.includes("Nobody is named in its place before the time you set has passed.")`), "The page doesn't say that nobody is named yet");
  check(!(await run(`Boolean(${notice("warning")})`)), "A handoff that only waits out its time is shown as a warning");
  await pictured("handoff-grace", notice("info"), { block: "center" });
  // The time passes. The one listed session couldn't lead, nobody knows the work, and no session is created.
  const waits = await ask({ step: "autonomy-later", ms: 11 * 60_000, run: RUN });
  check(waits.acts === 0 && waits.handoff?.state === "no-successor" && JSON.stringify(waits.handoff.passedOver.map((p) => p.session)) === JSON.stringify([keys.lead, keys.mobile]), `The handoff after the time passed: ${JSON.stringify(waits)}`);
  await refresh();
  await wait(`${notice("warning")}?.textContent.includes("Nobody could be named in its place: the run waits for you.")`, "a handoff that waits for the owner");
  const waiting = await run(`${notice("warning")}.textContent`);
  // Each session that was passed over, with the engine's own sentences for what it lacks and what can't be told of it.
  check([ELSEWHERE, ALSO].every((name) => waiting.includes(`${name}: `)) && waits.handoff.passedOver.every((p) => p.lacks.every((l) => waiting.includes(l.says))) && waiting.includes(busy), `The page doesn't say why each listed session was passed over: ${waiting}`);
  check(!waiting.includes(FREE), `The page names a session that isn't listed and doesn't know the work: ${waiting}`);
  // Each on a line of its own, in the owner's order, and what the owner can do after them: never one run of sentences.
  const each = await run(`[...${notice("warning")}.querySelectorAll("li")].map((li) => li.textContent)`);
  check(each.length === 2 && each[0].startsWith(`${ELSEWHERE}: `) && each[1].startsWith(`${ALSO}: `) && !each.some((l) => l.includes("Agent Connector doesn't create")), `The sessions that were passed over aren't listed one to a line: ${JSON.stringify(each)}`);
  check(waiting.includes("Agent Connector doesn't create a session to lead. Name a leader yourself, or wait for this one to return."), `The page doesn't say what the owner can do: ${waiting}`);
  check(!(await run(`Boolean(${notice("info")})`)), "A handoff that waits for the owner is shown as a note");
  same(await ask({ step: "coordinator-runs", streams }), before, "A handoff that waits changed a run or its leader");
  same((await view(RUN)).acts.length, 0, "A handoff that waits was counted as a step");
  await pictured("handoff-waits", notice("warning"), { block: "center" });
  // The leader returns: it keeps its run, and nothing is said any more.
  away.delete("auth");
  const back = await ask({ step: "autonomy-back", by: "auth", run: RUN });
  check(back.handoff === null, `The engine still holds a handoff for a leader that is back: ${JSON.stringify(back)}`);
  // Nobody presses Refresh. What the owner changed in the form and didn't save stays over that read.
  await openForm("Change what is allowed");
  await run(`${number(HOLD)}.focus(); ${number(HOLD)}.select(); void 0`);
  await insert("5");
  await click(summary("Without asking"), "Without asking, to close it");
  await sleep(200);
  await click(summary("Without asking"), "Without asking, to open it again");
  await wait(`!${notice("warning")} && !${notice("info")}`, "nothing is said of a leader that is back");
  same(await run(`${number(HOLD)}.value`), "5", "What wasn't saved, after the section read itself again");
  same(await ask({ step: "coordinator-runs", streams }), before, "A leader that came back lost its run");
};
