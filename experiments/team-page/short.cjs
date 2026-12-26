// The part of the Team room's walk for short windows (docs/team.md, "In a short window"), run by itself with
// `capture.mjs --only room --room short`: a window zoomed to 200% or 150%, and one at the app's smallest size, with a
// plan that waits, long statuses, a failed read, a long draft and a workstream open. What is measured is what the owner
// can see of the conversation: the rows of pixels where it is drawn and no other part of the room is, over it or under
// it. The size of its box says nothing of that, and what is on top isn't enough: the conversation has no ground of its
// own, so a strip under it shows through its words. Every session is made up (test/team-page-world.ts).
module.exports = async ({ ask, open, room, run, wait, check, shot, size, zoom, tap, fits, inSight, click, type, button, labelled, says, row, item, composer, sleep, THEMES }) => {
  /** The window, its zoom, and what that leaves in CSS pixels. The first two are the audit's. */
  const SHORT = [
    [1280, 720, 2],
    [720, 480, 1.5],
    [720, 480, 1],
  ];
  /** Lower than usual, and not short: the room keeps its usual parts, and the strip and the draft give way. */
  const LOWER = [
    [1280, 612, 1],
    [1280, 660, 1],
    [760, 612, 1],
  ];
  const FLOOR = 120;
  const now = ".team-now";
  const at = async ([width, height, factor]) => {
    await size([width, height]);
    await zoom(factor);
    return run("`${innerWidth}x${innerHeight}`");
  };
  /** Whether a control can be pressed where it is drawn: on the page whole, with nothing over it. */
  const pressable = (code) =>
    run(`(() => { const el = ${code}; if (!el) return false; const r = el.getBoundingClientRect(); const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return r.height > 0 && r.top >= -1 && r.bottom <= innerHeight + 1 && (el.contains(top) || top?.contains(el)); })()`);
  const send = `document.querySelector(".team-compose .ui-composer-acts > :last-child")`;
  const ends = () => run(`(() => { const el = document.querySelector(".team-scroll"); return el.scrollHeight - el.scrollTop - el.clientHeight < 2; })()`);
  const latest = `document.querySelector(".team-latest button")`;
  const column = () => run(`document.querySelector(".team-main").scrollTop`);
  /** What can be seen as things stand: at least the floor, and no words of the conversation under or over anything. */
  const clearly = async (name, where) => {
    const { clear, mixed, box } = await inSight();
    console.log(`Short: ${name}, ${where}: ${clear}px of the conversation can be seen (its box: ${box}px)${mixed.length ? `, and words of it run into something else: ${mixed.slice(0, 3).join(" | ")}` : ""}`);
    check(clear >= FLOOR, `${name}, ${where}: ${clear}px of the conversation can be seen`);
    check(!mixed.length, `${name}, ${where}: words of the conversation run into something else: ${mixed.slice(0, 4).join(" | ")}`);
  };
  /**
   * As the room opened: nothing is scrolled before it is measured. Then an owner who reads back, with the button that
   * goes to the end. `whole`: the way to write is there without scrolling anything but the conversation. `still`: so is
   * the header, and the middle column has nothing to scroll.
   */
  const readable = async (name, where, { whole = true, still = false } = {}) => {
    // It opens at its end, or at the mark of what is new since the owner last read.
    check((await ends()) || (await run(`Boolean(document.querySelector(".team-divider--unread"))`)), `${name}, ${where}: the conversation didn't open at its end`);
    await clearly(name, where);
    if (await run(`(() => { const el = document.querySelector(".team-scroll"); if (el.scrollHeight - el.clientHeight < 160) return false; el.scrollTop = el.scrollHeight - el.clientHeight - 150; return true; })()`)) {
      const stood = await column();
      await wait(`Boolean(${latest})`, `Jump to latest, ${name}, ${where}`);
      await sleep(80);
      await clearly(`${name}, reading back`, where);
      check((await column()) === stood, `${name}, ${where}: reading back scrolled the column`);
      check(await pressable(latest), `${name}, ${where}: "Jump to latest" can't be pressed`);
      await click(latest, "Jump to latest");
      await wait(`!${latest}`, `the end of the conversation, ${name}, ${where}`);
      await run(`(() => { const el = document.querySelector(".team-scroll"); el.scrollTop = el.scrollHeight; })()`);
    }
    const heading = await run(`(() => { const h = document.querySelector(".team-main-title h1"), r = h.getBoundingClientRect(), b = h.parentElement.getBoundingClientRect(); return r.top >= b.bottom - 1 ? 0 : Math.round(Math.min(r.right, b.right) - r.left); })()`);
    check(heading === 0 || heading >= 60, `${name}, ${where}: ${heading}px of the heading are left`);
    // What stands over the conversation is a notice with its button, or whose conversation this is: never a sliver of it.
    check(await run(`(() => { const top = document.querySelector(".team-top"); return top.scrollHeight <= top.clientHeight + 1 && top.offsetHeight >= [...top.children].reduce((sum, el) => sum + el.offsetHeight, 0); })()`), `${name}, ${where}: what stands over the conversation is cut`);
    if (!whole) await run(`document.querySelector(".team-compose").scrollIntoView({ block: "nearest" })`);
    for (const [what, code] of [
      ["the field", composer],
      ["the button that sends", send],
    ])
      check(await pressable(code), `${name}, ${where}: ${what} can't be reached`);
    // Everything in the header, each by itself, where the column had to scroll once it is scrolled to.
    if (still) check(await run(`(() => { const m = document.querySelector(".team-main"); return m.scrollHeight <= m.clientHeight + 1; })()`), `${name}, ${where}: the middle column has to be scrolled`);
    else await run(`document.querySelector(".team-main-head").scrollIntoView({ block: "nearest" })`);
    const head = await run(`[...document.querySelectorAll(".team-main-head button")].map((b) => b.getAttribute("aria-label") ?? b.textContent)`);
    for (const [i, what] of head.entries()) check(await pressable(`document.querySelectorAll(".team-main-head button")[${i}]`), `${name}, ${where}: "${what}" in the header can't be reached`);
  };
  const each = async (name, ready, options = {}) => {
    for (const theme of options.themes ?? THEMES)
      for (const window of options.windows ?? SHORT) {
        await zoom(1);
        await size([1440, 900]);
        await room("", theme);
        await options.prepare?.();
        const where = await at(window);
        await wait(ready, `${name}, ${theme}, ${where}`);
        await sleep(200);
        await readable(name, `${where}, ${theme}`, options);
        const file = `short-${name}-${theme}-${where}`;
        await fits(file);
        await shot(file);
      }
  };

  /** The engine stops answering what the room reads, until the page is loaded again. */
  const deaf = async () => {
    await run(`(() => { const real = window.fetch; window.fetch = (input, init) => (String(input).includes("/api/v1/working-state/runs") ? Promise.reject(new TypeError("Failed to fetch")) : real(input, init)); })()`);
    await ask({ step: "feedback-working" });
  };

  await open({ web: "this", replies: true });
  await ask({ step: "short-plan" });
  await room("");
  await each("plan-waits", says("Awaiting your approval", now), { still: true });

  // ---- one line that opens, and the conversation stays where it was read ----
  const [ZOOMED, SMALL] = SHORT;
  const line = (n) => `[...document.querySelectorAll(".team-talk > li")].find((l) => l.textContent.includes("Answer ${n}:"))`;
  /** Where a line is in the window: what the owner's eyes are on, whatever scrolled. */
  const top = (n) => run(`Math.round(${line(n)}.getBoundingClientRect().top)`);
  const focused = () => run(`document.activeElement?.closest(".team-now") ? document.activeElement.getAttribute("aria-label") : document.activeElement?.tagName`);
  for (const window of [ZOOMED, SMALL])
    for (const back of [false, true]) {
      await zoom(1);
      await size([1440, 900]);
      await room("");
      const where = `${await at(window)}${back ? ", reading back" : ""}`;
      await wait(`Boolean(document.querySelector(".team[data-short]"))`, "the short room");
      await sleep(200);
      check(await ends(), `${where}: the conversation opened away from its end`);
      if (back) await run(`${line(3)}.scrollIntoView({ block: "start" })`);
      await run(`document.querySelector(".team-main").scrollTop = 0`);
      await sleep(150);
      const before = await top(3);
      // With the keyboard, which stays on the button both times.
      await run(`${labelled("Show all of it", now)}.focus()`);
      await tap("Enter", "\r");
      await wait(says("Last activity", now), "the whole strip");
      await sleep(150);
      check((await focused()) === "Show one line of it", `${where}: after opening the strip the keyboard is on ${await focused()}`);
      await clearly("strip-open", where);
      if (back) check(Math.abs((await top(3)) - before) <= 1, `${where}: opening the strip moved the line that was read by ${(await top(3)) - before}px`);
      else check(await ends(), `${where}: opening the strip left the end of the conversation out of sight`);
      await shot(`short-strip-open${back ? "-back" : ""}-${where.split(",")[0]}`);
      await tap("Enter", "\r");
      await wait(`Boolean(document.querySelector(".team-now--line"))`, "the strip in one line again");
      await sleep(150);
      check((await focused()) === "Show all of it", `${where}: after closing the strip the keyboard is on ${await focused()}`);
      await clearly("strip-closed", where);
      if (back) check(Math.abs((await top(3)) - before) <= 1, `${where}: closing the strip moved the line that was read by ${(await top(3)) - before}px`);
      if (!back) continue;
      // A lower window, and then a notice that comes while the owner reads.
      await size([window[0], window[1] - 40]);
      await sleep(200);
      check(Math.abs((await top(3)) - before) <= 1, `${where}: a lower window moved the line that was read by ${(await top(3)) - before}px`);
      await deaf();
      await wait(says("Team not updated", ".team-top"), "the notice");
      await sleep(200);
      check(Math.abs((await top(3)) - before) <= 1, `${where}: a notice moved the line that was read by ${(await top(3)) - before}px`);
    }

  // ---- the owner's own part in it: the plan, the overview with its pause and stop, and who leads ----
  for (const window of [ZOOMED, SMALL]) {
    await zoom(1);
    await size([1440, 900]);
    await room("");
    const where = await at(window);
    await click(button("Review the plan", now), "Review the plan, in the strip");
    await wait(says("Approve the plan?", ".team-main"), "the plan");
    await run(`${button("Approve", ".team-main")}.scrollIntoView({ block: "center" })`);
    check(await pressable(button("Approve", ".team-main")), `${where}: Approve can't be reached`);
    await fits(`the plan, ${where}`);
    await shot(`short-plan-${where}`);
    await click(`[...document.querySelectorAll(".team-main-head button")].find((b) => b.textContent === "Conversation")`, "Conversation");
    await click(`document.querySelector('.team-main-icons [aria-label^="Show the overview"]')`, "Show the overview");
    await wait(`document.querySelector(".team").dataset.side === "open"`, "the overview");
    await sleep(250);
    for (const name of ["Pause this run", "Stop run"]) {
      await run(`${button(name, ".team-side")}.scrollIntoView({ block: "center" })`);
      check(await pressable(button(name, ".team-side")), `${where}: ${name} can't be reached`);
    }
    await shot(`short-overview-${where}`);
    await run(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); void 0`);
    await wait(`document.querySelector(".team").dataset.side === "closed"`, "the overview closed");
    await click(`document.querySelector(".team-leader-menu")`, "the leader's menu");
    await wait(`Boolean(document.querySelector("[role=menu]"))`, "the open menu");
    await sleep(100);
    const last = `[...document.querySelectorAll("[role=menu] [role^=menuitem]")].at(-1)`;
    await run(`${last}.scrollIntoView({ block: "nearest" })`);
    check(await pressable(last), `${where}: the last of the leader's menu can't be reached`);
    await fits(`the leader's menu, ${where}`);
    await shot(`short-leader-menu-${where}`);
    await run(`document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); void 0`);
  }

  // ---- a long draft, and text that is still being composed ----
  const LONG = Array.from({ length: 14 }, (_, i) => `Line ${i + 1} of what I want to say about signing up.`).join("\n");
  await each("long-draft", says("Awaiting your approval", now), { whole: false, prepare: () => type(composer, LONG, "the composer") });
  for (const window of [ZOOMED, SMALL]) {
    await zoom(1);
    await size([1440, 900]);
    await room("");
    await type(composer, "", "the composer");
    const where = await at(window);
    await run(`${composer}.focus()`);
    await type(composer, LONG.split("\n").slice(0, 6).join("\n"), "the composer");
    await sleep(200);
    await clearly("six-lines", where);
    for (const [what, code] of [["the field", composer], ["the button that sends", send]]) check(await pressable(code), `six lines, ${where}: ${what} went out of the window while the owner wrote`);
    await shot(`short-six-lines-${where}`);
  }
  await zoom(1);
  await size([1440, 900]);
  await room("");
  await type(composer, "\u306b\u307b\u3093", "the composer");
  await at(SMALL);
  await run(`(() => { window.sent = 0; const real = window.fetch; window.fetch = (input, init = {}) => { if ((init.method ?? "GET") !== "GET") window.sent++; return real(input, init); }; ${composer}.focus();
    ${composer}.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    ${composer}.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true, cancelable: true })); })()`);
  await sleep(300);
  check((await run("window.sent")) === 0 && (await run(`${composer}.value`)) === "\u306b\u307b\u3093", "Enter while text is composed sent it");
  await readable("composing", "480x321");
  await zoom(1);
  await size([1440, 900]);
  await type(composer, "", "the composer");

  // ---- a workstream's own conversation: one more line over it ----
  await click(row("Mobile app"), "the Mobile app workstream");
  await each("workstream", says("Messages and updates for Mobile app.", ".team-top"));
  await click(button("Show everything", ".team-top"), "Show everything");

  // ---- tasks, one of them blocked with a long reason, and a long step ----
  await zoom(1);
  await size([1440, 900]);
  await room("");
  await click(button("Review the plan", now), "Review the plan");
  await click(button("Approve", ".team-main"), "Approve");
  await wait(`/\\d offered|\\d ready/.test(document.querySelector("${now}").textContent)`, "assignments once the plan is approved");
  await ask({ step: "short-blocked" });
  await wait(says("1 blocked", now), "the blocked task");
  await each("blocked", says("Needs you:", now), {
    still: true, prepare: () => ask({ step: "feedback-working" }) });
  await each("blocked-open", says("in another time zone", now), {
    whole: false,
    prepare: async () => {
      await at(ZOOMED);
      await click(labelled("Show all of it", now), "Show all of it");
      await click(`document.querySelector("${now} summary")`, "Who has what").catch(() => {});
    },
  });

  // The same in windows that are only lower than usual, with the tasks listed and a long draft.
  await each("lower", `${says("1 blocked", now)} && !document.querySelector(".team[data-short]")`, { windows: LOWER });
  await each("lower-draft", `${says("1 blocked", now)} && !document.querySelector(".team[data-short]")`, { windows: LOWER, prepare: () => type(composer, LONG, "the composer") });
  await type(composer, "", "the composer");

  // ---- the engine doesn't answer: the notice is there, and so is the conversation ----
  await each("not-updated", says("Team not updated", ".team-top"), { whole: false, prepare: deaf });
  await each("lower-not-updated", says("Team not updated", ".team-top"), { whole: false, windows: [...LOWER, [760, 560, 1], [1280, 515, 1]], prepare: deaf });
};
