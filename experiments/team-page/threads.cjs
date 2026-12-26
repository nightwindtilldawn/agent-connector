// The part of the Team room's walk that goes between workstreams (docs/team.md, "The Team page"), run by itself with
// `capture.mjs --only room --room threads`: one leader, two workstreams with a conversation each, and the project's
// own. What is typed, sent, queued, refused, answered and read in one of them is not said of another, and a run's
// assignments are the same wherever the owner looks. room.cjs hands it the window and the page's parts. Every session
// is made up (test/team-page-world.ts), and what the owner does is pressed.
module.exports = async ({ ask, open, room, run, wait, check, shot, size, fits, click, type, button, labelled, field, says, row, composer, sleep, THEMES }) => {
  const AT = [
    [1440, 900],
    [390, 800],
  ];
  const now = ".team-now";
  const talk = ".team-talk";
  const [SHOP, APP, ALL] = ["Checkout", "Mobile app", "All workstreams"];
  const strip = () => run(`document.querySelector("${now}")?.textContent ?? ""`);
  const feed = () => run(`document.querySelector("${talk}")?.textContent ?? ""`);
  const mine = () => run(`[...document.querySelectorAll(".team-line--owner")].map((l) => l.textContent)`);
  /** Goes to a conversation by its row in the left column. The row of the one that is open would close it. */
  const go = async (name) => {
    const chosen = `${row(name)}?.matches("[aria-current=true], [aria-pressed=true], [aria-selected=true]")`;
    await wait(row(name), name);
    if (!(await run(chosen))) await click(row(name), name);
    await wait(chosen, `${name}, chosen`);
    await sleep(120);
  };
  const send = async (text) => {
    await type(composer, text, "the composer");
    await click(button("Message leader", ".team-compose"), "Message leader");
    await wait(`${composer}.value === ""`, "the composer, empty once it was sent");
  };
  /** The body of every request the page makes that isn't a read, from here on. */
  const watch = () =>
    run(`(() => { if (window.posted) return void (window.posted.length = 0); const real = window.fetch; window.posted = [];
      window.fetch = (input, init = {}) => { if ((init.method ?? "GET") !== "GET") window.posted.push(String(input) + " " + String(init.body ?? "")); return real(input, init); }; })()`);
  const posted = () => run("window.posted.slice()");
  const both = async (name, where, ready) => {
    for (const theme of THEMES)
      for (const at of AT) {
        await size(AT[0]);
        await room("", theme);
        await go(where);
        await ask({ step: "feedback-working" });
        await size(at);
        await wait(ready, `${name}, ${theme}, ${at[0]}`);
        await sleep(200);
        const file = `threads-${name}-${theme}-${at[0]}x${at[1]}`;
        await fits(file);
        await shot(file);
      }
    await size(AT[0]);
    await room("");
  };

  await open({ web: "this", replies: true });
  await ask({ step: "threads-begin" });
  await room("");

  // ---- what is typed stays with the conversation it was typed in ----
  await go(SHOP);
  await wait(says("No messages or updates in this workstream yet.", ".team-main"), "a workstream nothing was said in");
  check(await run(`${composer}.placeholder.includes(${JSON.stringify(SHOP)})`), `In ${SHOP}, the field says "${await run(`${composer}.placeholder`)}"`);
  await type(composer, "A draft for the shop.", "the composer");
  await go(APP);
  check((await run(`${composer}.value`)) === "", `${APP} shows what was typed in ${SHOP}`);
  await type(composer, "A draft for the app.", "the composer");
  await go(ALL);
  check((await run(`${composer}.value`)) === "", `${ALL} shows what was typed in a workstream`);
  await go(SHOP);
  check((await run(`${composer}.value`)) === "A draft for the shop.", `${SHOP} lost its draft`);
  await go(APP);
  check((await run(`${composer}.value`)) === "A draft for the app.", `${APP} lost its draft`);
  await type(composer, "", "the composer");

  // ---- the leader works on one conversation's message ----
  await watch();
  await go(SHOP);
  const SAME = "What is left to do here?";
  await send(SAME);
  await wait(says("Delivered. No reply visible here yet.", talk), "the message, delivered");
  check((await posted()).length === 1, `One message made ${(await posted()).length} requests`);
  check(!(await posted()).some((p) => p.includes(SHOP)), "The workstream's name went out with the message");
  await ask({ step: "feedback-tests" });
  await wait(says("Since your message from", now), "the leader's work, tied to that message");
  await both("working-here", SHOP, says("Running tests", now));
  await go(APP);
  await wait(says("Running tests", now), "the leader's work, seen from the other workstream");
  // It is on the owner's own message, sent in another conversation: that is said, with the conversation's name.
  check(new RegExp(`Since your message from [\\d:]+ [AP]M in ${SHOP} reached it`).test(await strip()), `${APP}, while the leader works on the message sent in ${SHOP}: "${await strip()}"`);
  check((await mine()).length === 0, `${APP} shows a message sent in ${SHOP}`);
  await both("working-elsewhere", APP, says("Running tests", now));

  // ---- the same words in the other conversation, held behind that turn ----
  await ask({ step: "feedback-hold" });
  await go(APP);
  await send(SAME);
  await wait(says("Queued. Not confirmed as delivered yet.", talk), "the same words, queued");
  check((await mine()).length === 1, `${APP} shows ${(await mine()).length} messages of the owner's`);
  await both("queued", APP, says("Queued. Not confirmed as delivered yet.", talk));
  await go(SHOP);
  check(!(await feed()).includes("Queued."), `${SHOP} says that the message of ${APP} is queued`);
  check((await mine()).length === 1 && (await feed()).includes("Delivered. No reply visible here yet."), `${SHOP} lost how its own message stands: ${JSON.stringify(await mine())}`);
  check(!/Not tied to your message/.test(await strip()), `${SHOP}, while a message waits in ${APP}: "${await strip()}"`);
  await go(ALL);
  const together = await mine();
  check(together.length === 2 && together.some((m) => m.includes(SHOP)) && together.some((m) => m.includes(APP)), `${ALL} doesn't say which conversation each message is in: ${JSON.stringify(together)}`);
  await both("queued-all", ALL, says("Queued. Not confirmed as delivered yet.", talk));

  // ---- an answer belongs to the conversation it answers ----
  await ask({ step: "threads-answer", text: "In the shop, only the receipt is left." });
  await go(SHOP);
  await wait(says("only the receipt is left", talk), "the answer, where it was asked");
  check(!(await feed()).includes("No reply visible"), `${SHOP} has the answer and says there is none`);
  await go(APP);
  check(!(await feed()).includes("only the receipt is left"), `${APP} shows the answer to ${SHOP}`);
  await ask({ step: "feedback-let-in" });
  await wait(says("Delivered. No reply visible here yet.", talk), "the queued message, delivered after the turn");
  await go(SHOP);
  check(!(await feed()).includes("No reply visible"), `${SHOP}: a message delivered in ${APP} took its answer away`);
  // Steps and what they gave back are in the log between the message and the answer.
  await ask({ step: "feedback-tests" });
  await ask({ step: "threads-answer", text: "In the app, the camera screen is left." });
  await go(APP);
  await wait(says("the camera screen is left", talk), "the answer after several steps, where it was asked");
  await go(SHOP);
  check(!(await feed()).includes("the camera screen is left"), `${SHOP} shows the answer to ${APP}`);

  // ---- the page loaded again, and the browser's own record of what was sent gone ----
  for (const lost of [false, true]) {
    if (lost) await run(`for (const k of Object.keys(localStorage)) if (k.includes("sent")) localStorage.removeItem(k); void 0`);
    await room("");
    for (const [name, has, not] of [
      [SHOP, "only the receipt is left", "the camera screen is left"],
      [APP, "the camera screen is left", "only the receipt is left"],
    ]) {
      await go(name);
      await wait(says(has, talk), `${name} after a reload${lost ? ", without the browser's record" : ""}`);
      const text = await feed();
      check(!text.includes(not) && text.includes(SAME), `${name} after a reload${lost ? ", without the browser's record" : ""}: ${text}`);
      check(!text.includes("[Team thread"), `${name} shows the code its messages carry`);
    }
  }
  await go(ALL);
  check(!(await feed()).includes("[Team thread"), `${ALL} shows the code its messages carry`);
  await both("answered-all", ALL, says("the camera screen is left", talk));

  // ---- a message that was refused goes back where it was written ----
  await ask({ step: "threads-refuse", on: true });
  await go(SHOP);
  await send("Please also check the refund page.");
  await wait(`Boolean(${button("Edit it", talk)})`, "the refused message, with a way to edit it");
  await go(APP);
  check(!(await feed()).includes("refund page"), `${APP} shows a message refused in ${SHOP}`);
  await go(ALL);
  await shot(`threads-refused-all-${THEMES[0]}-1440x900`);
  await click(button("Edit it", talk), "Edit it, from all of them");
  await wait(`${composer}.value.includes("refund page") && ${composer}.placeholder.includes(${JSON.stringify(SHOP)})`, `the words back in ${SHOP}`);
  await ask({ step: "threads-refuse", on: false });

  // ---- a goal from a draft: the run is the project's, and only that draft is used up ----
  await watch();
  await type(composer, "Ship the receipt.", "the composer");
  await go(APP);
  await type(composer, "Ship the receipt.", "the composer");
  await go(SHOP);
  const goal = field("Goal", "dialog[open]");
  await click(button("Start a team run…", ".team-compose"), "Start a team run");
  await wait(`${goal}?.value === "Ship the receipt."`, "the form with the draft as its goal");
  await click(labelled("Close", "dialog[open]"), "Close");
  await sleep(400);
  check((await posted()).length === 0 && (await ask({ step: "feedback-runs" })) === 0, `Opening and closing the form sent ${JSON.stringify(await posted())}`);
  // Opened again from another conversation, and started there.
  await go(ALL);
  await click(button("Start a run…", ".team-side"), "Start a run, in the overview");
  await wait(`${goal}?.value === "Ship the receipt."`, "the goal that was kept");
  await click(button("Start run", "dialog[open]"), "Start run");
  await wait(says("Planning. Nobody is assigned until you approve a plan", now), "planning, with nobody assigned");
  await go(SHOP);
  check((await run(`${composer}.value`)) === "", `The run has the draft of ${SHOP} as its goal, and it is still there to be sent`);
  check(await run(says("Planning. Nobody is assigned until you approve a plan", now)), `${SHOP} doesn't say that the run is being planned`);
  await go(APP);
  check((await run(`${composer}.value`)) === "Ship the receipt.", `Starting the run took the draft of ${APP}, which has the same words`);
  await type(composer, "", "the composer");

  // ---- assignments are the run's, whichever conversation is open ----
  await ask({ step: "propose" });
  for (const name of [SHOP, APP, ALL]) {
    await go(name);
    await wait(says("Awaiting your approval of the plan. Nobody is assigned before it", now), `the plan that waits, in ${name}`);
  }
  await click(button("Review the plan", now), "Review the plan, in the strip");
  await click(button("Approve", ".team-main"), "Approve");
  await wait(`/\\d offered|\\d ready/.test(document.querySelector("${now}").textContent)`, "assignments once the plan is approved");
  await ask({ step: "feedback-claims" });
  await room("");
  const work = {};
  for (const name of [SHOP, APP, "Login fixes", ALL]) {
    await go(name);
    await wait(says("1 working", now), `the task that is worked on, in ${name}`);
    work[name] = await run(`[...document.querySelectorAll("${now} .team-now-row")].at(-1).textContent + [...document.querySelectorAll("${now} .team-now-tasks > li")].map((l) => l.textContent).join("|")`);
  }
  check(new Set(Object.values(work)).size === 1, `Assignments differ by the conversation that is open: ${JSON.stringify(work)}`);
  await go("Login fixes");
  check((await feed()).includes("I can see the wrong expiry in the log."), "The run's workstream doesn't have its own worker's update");
  await go(SHOP);
  check(!(await feed()).includes("I can see the wrong expiry in the log."), `${SHOP} shows the update of another workstream`);
  await both("assignments", "Login fixes", says("1 working", now));

  // ---- what an agent's row does: its own conversation, and beside it what it did for the team ----
  await click(labelled("Filter Team activity for Codex · Auth", ".team-rail"), "Codex · Auth's Team activity");
  await wait(says("Team activity for Codex · Auth.", ".team-main"), "its Team activity");
  check((await feed()).includes("I can see the wrong expiry in the log."), "A session's Team activity lacks its update");
  check(!(await feed()).includes("the camera screen is left"), "A session's Team activity shows what the leader said");
  await shot(`threads-session-activity-${THEMES[0]}-1440x900`);
  await go(ALL);

  // ---- another leader: each message keeps its conversation and whom it was written to ----
  await ask({ step: "feedback-other-leader" });
  await wait(says("Docs and reviews", now), "the new leader in the strip");
  await go(SHOP);
  check((await feed()).includes("only the receipt is left") && !(await feed()).includes("the camera screen is left"), `${SHOP} lost its conversation with another leader`);
  check(!(await strip()).includes("Running tests"), "The new leader is shown with activity that isn't its own");
  await shot(`threads-other-leader-${THEMES[0]}-1440x900`);

  // An agent's row opens the agent's own conversation, outside Team.
  await click(row("Codex · Mobile"), "Codex · Mobile");
  await wait(`!document.querySelector(".team[data-state]")`, "its own conversation, outside Team");
};
