// The part of the Team room's walk that follows one message (docs/team.md, "What the leader is doing and who has
// work"), run by itself with `capture.mjs --only room --room feedback`: before it is sent, delivered with no run open,
// queued behind an earlier turn, and taken as the goal of a run whose plan is then approved. room.cjs hands it the
// window and the page's parts. Every session is made up (test/team-page-world.ts), and what the owner does is pressed.
module.exports = async ({ ask, open, room, run, wait, check, shot, size, fits, inSight, click, type, button, labelled, field, says, composer, sleep, THEMES }) => {
  const AT = [
    [1440, 900],
    [1280, 720],
    [390, 800],
  ];
  const now = ".team-now";
  /** The strip, the field and the way to send are on the page whole, whatever is said in the strip. */
  const whole = async (name) => {
    const away = await run(`(() => { const h = document.documentElement.clientHeight;
      return [".team-now", ".team-compose textarea", ".team-compose .ui-composer-acts"].filter((q) => { const r = document.querySelector(q)?.getBoundingClientRect(); return !r || r.height < 8 || r.top < 0 || r.bottom > h + 1; }); })()`);
    check(!away.length, `${name}: not whole on the page: ${away.join(", ")}`);
    // What is drawn with nothing over it, not how high its box is: a box can lie under the strip.
    const { clear, mixed } = await inSight();
    check(clear >= 120, `${name}: ${clear}px of the conversation can be seen`);
    check(!mixed.length, `${name}: words of the conversation run into something else: ${mixed.slice(0, 4).join(" | ")}`);
  };
  const both = async (name, ready, prepare = async () => {}) => {
    for (const theme of THEMES)
      for (const at of AT) {
        await size(at);
        await room("", theme);
        await prepare();
        await wait(ready, `${name}, ${theme}, ${at[0]}`);
        await run(`(() => { const el = document.querySelector(".team-scroll"); if (el) el.scrollTop = el.scrollHeight; })()`);
        await sleep(150);
        const file = `feedback-${name}-${theme}-${at[0]}x${at[1]}`;
        await fits(file);
        await whole(file);
        await shot(file);
      }
    await size(AT[0]);
    await room("");
  };
  /** Every request the page makes that isn't a read, from here on. */
  const watch = () =>
    run(`(() => { if (window.posted) return void (window.posted.length = 0); const real = window.fetch; window.posted = [];
      window.fetch = (input, init = {}) => { if ((init.method ?? "GET") !== "GET") window.posted.push(String(input)); return real(input, init); }; })()`);
  const posted = () => run("window.posted.slice()");
  const runs = () => ask({ step: "feedback-runs" });

  await open({ web: "this", replies: true });
  await ask({ step: "feedback-begin" });
  await room("");

  // Before anything is sent: both ways are there by name, and the project's work is nobody's assignment.
  await both("before-send", `${says("Message leader", ".team-compose")} && ${says("Start a team run…", ".team-compose")}`);
  await wait(says("Across the project: 4 agents, 2 working", ".team-main"), "the project's own count, said as the project's");
  check(await run(says("No Team run\u00a0· No Team assignments", now)), "Before a message, the strip doesn't say that there is no run and nobody has work");

  // A message with no run: delivered, tied to what came after it, and still nobody's assignment.
  const REQUEST = "Please write a detailed assessment of the Team page: open it, test every part and tell me what confuses people.";
  await watch();
  await type(composer, REQUEST, "the composer");
  await click(button("Message leader", ".team-compose"), "Message leader");
  await wait(says("Delivered. No reply visible here yet.", ".team-talk"), "the message, delivered");
  check((await posted()).length === 1, `One message made ${(await posted()).length} requests`);
  await ask({ step: "feedback-tests" });
  await wait(says("Running tests", now), "the step the leader is on");
  check(await run(`/Working\\s· Last activity \\d+s ago\\s· Running tests\\s· Since your message from/.test(document.querySelector("${now}").textContent)`), `The leader's line reads: ${await run(`document.querySelector("${now}").textContent`)}`);
  check(await run(says("No Team assignments for this message", now)), "With no run, the strip doesn't say that the message made no assignment");
  const lines = await run(`document.querySelectorAll(".team-talk > li").length`);
  const age = () => run(`document.querySelector("${now}").textContent.match(/Last activity (\\d+)s ago/)?.[1]`);
  const ages = [];
  for (const began = Date.now(); Date.now() - began < 2600; await sleep(200)) ages.push([Date.now() - began, await age()]);
  check(Number(ages.at(-1)[1]) > Number(ages[0][1]), `The age of the last activity stands still: ${JSON.stringify(ages)}`);
  check((await run(`document.querySelectorAll(".team-talk > li").length`)) === lines, "Activity added a line to the conversation");
  check(!(await run(`Boolean(document.querySelector("${now}").closest("[aria-live], [role=status], [role=log]") ?? document.querySelector("${now} [aria-live], ${now} [role=status]"))`)), "The ticking line is announced");
  await both("chat-only", says("Running tests", now), () => ask({ step: "feedback-working" }));

  // A second message while that turn goes on: its client holds it.
  await ask({ step: "feedback-hold" });
  await type(composer, "Also compare it with the page before this release.", "the composer");
  await click(button("Message leader", ".team-compose"), "Message leader");
  const queued = `${says("Queued. Not confirmed as delivered yet.", ".team-talk")} && ${says("Not tied to your message from", now)}`;
  await wait(queued, "the message, queued");
  await wait(`/Sent \\d+s ago\\./.test(document.querySelector(".team-line--newest").textContent)`, "how long it has waited");
  await both("queued", queued, () => ask({ step: "feedback-working" }));
  check(await run(`document.querySelector(".team-line--newest .team-facts").textContent.includes("ToClaude Code · Lead the login work")`), "The queued message doesn't say whom it was written to");
  await ask({ step: "feedback-let-in" });
  await wait(says("Delivered. No reply visible here yet.", ".team-talk"), "the message, delivered after the turn");

  // From the message to a run: opened and closed, nothing is sent.
  await watch();
  const goal = field("Goal", "dialog[open]");
  const asGoal = `[...document.querySelectorAll(".team-line--owner")].find((l) => l.textContent.includes("detailed assessment"))?.querySelector(".team-as-goal")`;
  await click(asGoal, "Use as run goal");
  await wait(`${goal}?.value === ${JSON.stringify(REQUEST)}`, "the form with the message as its goal");
  check(await run(says("You already sent this to Claude Code · Lead the login work", "dialog[open]")), "The form doesn't say that the leader was already asked");
  for (const theme of THEMES) {
    await run(`document.documentElement.dataset.theme = ${JSON.stringify(theme)}; void 0`);
    await shot(`feedback-goal-prefilled-${theme}-1440x900`);
  }
  await run(`document.documentElement.dataset.theme = ${JSON.stringify(THEMES[0])}; void 0`);
  await click(labelled("Close", "dialog[open]"), "Close");
  await wait(`!document.querySelector("dialog[open]")`, "the form closed");
  // The same from what is typed and not sent: it stays in the field.
  await type(composer, "Only the header, please.", "the composer");
  await click(button("Start a team run…", ".team-compose"), "Start a team run");
  await wait(`${goal}?.value === "Only the header, please."`, "the form with the draft as its goal");
  await click(labelled("Close", "dialog[open]"), "Close");
  check((await run(`${composer}.value`)) === "Only the header, please.", "Closing the form took what was typed");
  await sleep(500);
  check((await posted()).length === 0 && (await runs()) === 0, `Opening and closing the form sent ${JSON.stringify(await posted())} and left ${await runs()} runs`);
  await type(composer, "", "the composer");
  // A goal the owner typed is never lost to a message: not to the first, nor to one taken again after a change.
  const kept = `[...document.querySelectorAll("dialog[open] .team-kept-goal")]`;
  const texts = () => run(`${kept}.map((k) => k.textContent.match(/“(.*)”/)?.[1])`);
  const beside = (text, name) => `[...(${kept}.find((k) => k.textContent.includes(${JSON.stringify(text)}))?.querySelectorAll("button") ?? [])].find((b) => b.textContent.trim() === ${JSON.stringify(name)})`;
  const [A, C] = ["Ship the importer first.", "Assess the header alone."];
  await click(button("Start a run…", ".team-side"), "Start a run, in the overview");
  await type(goal, A, "the goal");
  await click(labelled("Close", "dialog[open]"), "Close");
  await click(asGoal, "Use as run goal");
  await wait(`${goal}?.value === ${JSON.stringify(REQUEST)}`, "the message as the goal");
  await type(goal, C, "the goal, changed");
  check(await run(says("This goal was taken from your message to Claude Code", "dialog[open]")), "A goal that was changed is still said to be what was sent");
  await click(labelled("Close", "dialog[open]"), "Close");
  await click(asGoal, "Use as run goal, again");
  await wait(`${goal}?.value === ${JSON.stringify(REQUEST)}`, "the message as the goal again");
  check(JSON.stringify(await texts()) === JSON.stringify([A, C]), `The goals that are kept: ${JSON.stringify(await texts())}`);
  await shot(`feedback-goals-kept-${THEMES[0]}-1440x900`);
  await click(beside(A, "Put it back"), "Put it back");
  await wait(`${goal}?.value === ${JSON.stringify(A)}`, "the first goal, put back");
  check(JSON.stringify(await texts()) === JSON.stringify([C]), "Putting one goal back lost the other");
  await click(beside(C, "Discard it"), "Discard it");
  await wait(`${kept}.length === 0`, "nothing kept once it was discarded");
  // The same words typed in the form and in the composer: another draft in its place doesn't take the goal away.
  await click(labelled("Close", "dialog[open]"), "Close");
  for (const draft of [A, C]) {
    await type(composer, draft, "the composer");
    await click(button("Start a team run…", ".team-compose"), "Start a team run");
    await wait(`${goal}?.value === ${JSON.stringify(draft)}`, "the form with the draft as its goal");
    check(JSON.stringify(await texts()) === JSON.stringify(draft === A ? [] : [A]), `With "${draft}" in the form, these are kept: ${JSON.stringify(await texts())}`);
    await click(labelled("Close", "dialog[open]"), "Close");
  }
  await type(composer, "", "the composer");
  // Two long goals that begin alike: each can be read in full before it is discarded.
  const long = (end) => `${"Go through every page of the shop and write down what a new customer can't find. ".repeat(2)}${end}`;
  await click(button("Start a run…", ".team-side"), "Start a run, in the overview");
  await click(beside(A, "Discard it"), "Discard it");
  for (const end of ["Include refunds.", "Exclude refunds."]) {
    await type(goal, long(end), "a long goal");
    await click(labelled("Close", "dialog[open]"), "Close");
    await click(asGoal, "Use as run goal");
  }
  await wait(`${kept}.length === 2`, "both long goals, kept");
  await click(`${kept}[1].querySelector("summary")`, "the second one, in full");
  await wait(`${kept}[1].querySelector("details[open] p")?.textContent === ${JSON.stringify(long("Exclude refunds."))}`, "the whole of the second goal");
  await shot(`feedback-goals-long-${THEMES[0]}-1440x900`);
  for (let left = 2; left > 0; left--) {
    await click(`[...${kept}[0].querySelectorAll("button")].find((b) => b.textContent.trim() === "Discard it")`, "Discard it");
    await wait(`${kept}.length === ${left - 1}`, "one goal fewer");
  }
  await type(goal, "", "the goal");
  await click(labelled("Close", "dialog[open]"), "Close");
  check((await posted()).length === 0 && (await runs()) === 0, "Keeping and putting back goals sent something");

  // Confirmed: a run, then a plan, then assignments, in that order.
  const GOAL = "Find what confuses people on the Team page and fix it.";
  await type(composer, GOAL, "the composer");
  await click(button("Start a team run…", ".team-compose"), "Start a team run");
  await wait(`${goal}?.value === ${JSON.stringify(GOAL)}`, "the form with the draft as its goal");
  await click(button("Start run", "dialog[open]"), "Start run");
  await wait(says("Planning. Nobody is assigned until you approve a plan", now), "planning, with nobody assigned");
  check((await run(`${composer}.value`)) === "", "The run has the draft as its goal, and it is still there to be sent as a message");
  check((await runs()) === 1, "Start run didn't make one run");
  check(!(await run(`Boolean(${button("Start a team run…", ".team-compose")})`)), "With a run open, the composer offers to start another");
  await both("planning", says("Planning. Nobody is assigned until you approve a plan", now), () => ask({ step: "feedback-working" }));
  await ask({ step: "propose" });
  const waits = says("Awaiting your approval of the plan. Nobody is assigned before it", now);
  await wait(waits, "the plan that waits");
  await both("awaiting-approval", waits, () => ask({ step: "feedback-working" }));
  await click(button("Review the plan", now), "Review the plan, in the strip");
  await wait(says("Approve the plan?", ".team-main"), "the plan");
  await click(button("Approve", ".team-main"), "Approve");
  await wait(`/\\d offered|\\d ready/.test(document.querySelector("${now}").textContent)`, "assignments once the plan is approved");
  await ask({ step: "feedback-claims" });
  await wait(says("1 working", now), "a task that is worked on");
  await both("assignments", says("Who has what", now), () => ask({ step: "feedback-working" }));
  await ask({ step: "feedback-blocks" });
  await wait(says("I need a mailbox in another time zone to test it.", now), "why a task stands still, in its session's words");
  await both("blocked", says("1 blocked", now), () => ask({ step: "feedback-working" }));
  // What waits for the owner is a press away, and the press goes to its card.
  const see = button("See it", now);
  if (await run(`Boolean(${see})`)) {
    await click(see, "See it");
    await wait(`document.activeElement?.closest(".team-need")`, "the card of what waits");
  } else console.log("Room: a blocked task left no decision to the owner here, so there was no card to go to.");

  // Another leader: the first one's activity is gone, and its message still says whom it was written to.
  await ask({ step: "feedback-other-leader" });
  await wait(says("Docs and reviews", now), "the new leader in the strip");
  check(await run(says("No activity details available", now)), "The new leader is shown with activity that isn't its own");
  check(await run(`[...document.querySelectorAll(".team-line--owner")].some((l) => l.textContent.includes("detailed assessment") && l.textContent.includes("to Claude Code · Lead the login work"))`), "An earlier message no longer says whom it was written to");
  await shot(`feedback-other-leader-${THEMES[0]}-1440x900`);

  // A long silence in a turn, in a project of its own: the time of the last line, and nothing made of it.
  await open({ web: "this", replies: true });
  await ask({ step: "feedback-silence" });
  await room("");
  await wait(says("Leader · May be working", ".team-rail"), "the silent leader in the left column, as neither working nor available");
  const silent = `${says("Not known whether it is still working", now)} && ${says("Nothing seen since", now)}`;
  await wait(silent, "a leader that went silent");
  await both("silent", silent);
};
