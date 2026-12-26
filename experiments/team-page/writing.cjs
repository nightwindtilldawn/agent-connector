// The part of the Team room's walk for writing in short windows (docs/team.md, "In a short window"), run by itself with
// `capture.mjs --only room --room writing`. Each step of it is measured, one after the other as an owner takes them:
// all of the strip is opened, the Tab key goes to the field, and a draft grows there line by line. Nothing is scrolled
// by the walk. At each step at least the least of the conversation can be seen (`clearly` in room.cjs), and once the
// owner is in the field, so are the field and the button that sends. short.cjs measures the room at rest.
module.exports = async ({ ask, open, room, run, wait, focused, check, shot, size, zoom, at, tap, insert, mouse, deaf, clearly, pressable, click, type, button, labelled, says, row, composer, scroller, send, sleep, THEMES }) => {
  const [ZOOMED, SMALL] = [
    [1280, 720, 2],
    [720, 480, 1.5],
  ];
  /** The two of the audit, the app's smallest, one that is just short, and two that are only low. */
  const WINDOWS = [ZOOMED, SMALL, [720, 480, 1], [1280, 600, 1], [1280, 612, 1], [760, 612, 1]];
  const now = ".team-now";
  const opens = labelled("Show all of it", now);
  const inField = `document.activeElement === ${composer}`;
  const toField = async (where) => {
    for (let i = 0; i < 14 && !(await run(inField)); i++) await tap("Tab");
    check(await run(inField), `${where}: the Tab key didn't come to the field`);
  };
  const reachable = async (what) => {
    check(await pressable(composer), `${what}: the field can't be seen whole`);
    check(await pressable(send), `${what}: the button that sends can't be reached`);
  };
  const enter = async (window, theme, prepare) => {
    await zoom(1);
    await size([1440, 900]);
    await room("", theme);
    await type(composer, "", "the composer");
    await prepare?.();
    const where = `${await at(window)}, ${theme}`;
    await sleep(200);
    return where;
  };
  const writes = async (name, ready, { prepare, windows = WINDOWS } = {}) => {
    for (const theme of THEMES)
      for (const window of windows) {
        const where = await enter(window, theme, prepare);
        await wait(ready, `${name}, ${where}`);
        const step = async (what) => {
          await sleep(100);
          await clearly(`${name}, ${what}`, where);
        };
        await step("opened");
        if (await run(`Boolean(${opens})`)) {
          await run(`${opens}.focus()`);
          await tap("Enter", "\r");
          await wait(`!document.querySelector(".team-now--line")`, "the whole strip");
          await step("the strip opened");
        } else await run(`(document.querySelector("${now} button") ?? ${composer}).focus()`);
        await toField(`${name}, ${where}`);
        await step("in the field");
        await reachable(`${name}, in the field, ${where}`);
        for (let n = 1; n <= 14; n++) {
          await insert(`${n > 1 ? "\n" : ""}Line ${n} of this.`);
          if (![1, 2, 3, 6, 14].includes(n)) continue;
          await step(`${n} written`);
          await reachable(`${name}, ${n} written, ${where}`);
          if (n === 6) await shot(`writing-${name}-${where.replace(", ", "-")}`);
        }
        check((await run(`${composer}.value.split("\\n").length`)) === 14, `${name}, ${where}: the draft isn't what was typed`);
        await type(composer, "", "the composer");
        await step("cleared");
        await reachable(`${name}, cleared, ${where}`);
      }
  };

  await open({ web: "this", replies: true });
  await focused();
  await ask({ step: "short-plan" });
  await room("");
  await writes("plan-waits", says("Awaiting your approval", now));

  // ---- the mouse: nothing moves under it while it is down, and what it was pressed on is what is done ----
  for (const window of [ZOOMED, SMALL]) {
    const where = await enter(window, THEMES[0], () => type(composer, "One line of this.\nAnd two.", "the composer"));
    const openAll = async () => {
      await click(opens, "Show all of it");
      await wait(`!document.querySelector(".team-now--line")`, "the whole strip");
      await sleep(150);
      await run(`document.querySelector(".team-main").scrollTop = 1e6`);
      await sleep(150);
    };
    const place = () => run(`Math.round(${composer}.getBoundingClientRect().top)`);
    await openAll();
    const before = await place();
    await mouse(composer, async () => check((await place()) === before, `${where}: the field moved while the mouse was down on it`));
    check(await run(`${inField} && ${composer}.selectionStart === ${composer}.selectionEnd`), `${where}: a click in the field selected some of the draft`);
    await clearly("clicked in the field", where);
    await reachable(`clicked in the field, ${where}`);
    // An owner who reads back stays where they are in the conversation.
    await run(`${composer}.blur()`);
    await run(`${scroller}.scrollTop = 40`);
    await sleep(150);
    await openAll();
    await mouse(composer);
    check((await run(`${scroller}.scrollTop`)) === 40, `${where}: going to the field scrolled the conversation`);
    await clearly("clicked in the field, reading back", where);
    await run(`${composer}.blur()`);
    await openAll();
    await run(`(() => { window.sent = 0; const real = window.fetch; window.fetch = (input, init = {}) => { if ((init.method ?? "GET") !== "GET") window.sent++; return real(input, init); }; })()`);
    await mouse(send);
    await wait(`${composer}.value === ""`, "the composer, empty once it was sent");
    await sleep(300);
    check((await run("window.sent")) === 1, `${where}: a click on Message leader with the strip open sent ${await run("window.sent")} messages`);
    await clearly("sent with the strip open", where);
    // A prompt from the menu: it opens where its button is, also once the strip folded for it.
    await run(`document.activeElement.blur()`);
    await openAll();
    const prompts = button("Quick prompts", ".team-compose");
    await mouse(prompts);
    const first = `document.querySelector("[role=menu] [role^=menuitem]")`;
    await wait(first, "the prompts");
    check(await pressable(prompts), `${where}: Quick prompts went out of the window as its menu opened`);
    const gap = await run(`(() => { const m = document.querySelector("[role=menu]").getBoundingClientRect(), b = ${prompts}.getBoundingClientRect(); return Math.round(Math.min(Math.abs(b.top - m.bottom), Math.abs(m.top - b.bottom))); })()`);
    check(gap <= 12, `${where}: the prompts are ${gap}px from their button`);
    await mouse(first);
    await wait(`${composer}.value !== ""`, "the prompt, in the field");
    await clearly("a prompt chosen", where);
    await reachable(`a prompt chosen, ${where}`);
    await type(composer, "", "the composer");
  }

  // ---- with a line over the conversation, with a blocked task, and with a notice and a reason under the field ----
  await zoom(1);
  await size([1440, 900]);
  await room("");
  await click(row("Mobile app"), "the Mobile app workstream");
  await writes("workstream", says("Messages and updates for Mobile app.", ".team-top"), { windows: [ZOOMED, SMALL] });
  await click(button("Show everything", ".team-top"), "Show everything").catch(() => {});
  await zoom(1);
  await size([1440, 900]);
  await room("");
  await click(button("Review the plan", now), "Review the plan");
  await click(button("Approve", ".team-main"), "Approve");
  await wait(`/\\d offered|\\d ready/.test(document.querySelector("${now}").textContent)`, "assignments once the plan is approved");
  await ask({ step: "short-blocked" });
  await wait(says("1 blocked", now), "the blocked task");
  await writes("blocked", says("1 blocked", ".team"), { windows: [ZOOMED, SMALL, [1280, 612, 1]] });
  await writes("not-updated", says("Team not updated", ".team-top"), { prepare: deaf, windows: [ZOOMED, SMALL, [1280, 600, 1], [760, 612, 1]] });
};
