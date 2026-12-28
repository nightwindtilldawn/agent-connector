// The part of the Team room's walk for a run's turns, background tasks and long messages (docs/team.md, "The Team
// room"), run by itself with `capture.mjs --only room --room conversation`. Its three parts share nothing, so each can
// have a window of its own (`--states turns`, `background` or `messages`, and `--themes light` or `dark`), and all can
// run at once. With `--pictures` it only takes the pictures: the same scenes of an older build of the page can then be
// laid beside this one's. Every session and every text is made up (test/team-page-world.ts, test/team-talk-samples.ts).
module.exports = async ({ ask, open, room, run, wait, focused, check, shot, size, zoom, tap, fits, click, type, button, says, composer, send, pressable, scroller, sleep, THEMES, parts, pictures }) => {
  /** The window, its zoom, and its name in a picture's. */
  const AT = [
    [1440, 900, 1, "1440x900"],
    [640, 360, 1, "640x360"],
    [480, 321, 1, "480x321"],
    [1440, 900, 2, "1440x900-200"],
  ];
  const texts = await ask({ step: "conversation-texts" });
  const long = (await ask({ step: "conversation-long-elsewhere" })) ?? texts.long;
  const verify = pictures ? async () => {} : async (work) => work();
  const each = async (name, prepare, look = async () => {}, sizes = AT) => {
    for (const theme of THEMES)
      for (const [width, height, factor, at] of sizes) {
        await size([width, height]);
        await zoom(factor);
        await room("", theme);
        await prepare();
        await sleep(120);
        const file = `${name}-${theme}-${at}`;
        await verify(async () => {
          await fits(file);
          await look(file);
        });
        await shot(file);
      }
    await zoom(1);
    await size([1440, 900]);
    await room("", THEMES[0]);
  };
  const side = async () => {
    if (!(await run(`["inline", "open"].includes(document.querySelector(".team").dataset.side)`))) await click(`document.querySelector('.team-main-head [aria-label^="Show the overview"]')`, "the overview's button");
    await wait(`document.querySelector(".team-run")`, "the run's status");
    await run(`document.querySelector(".team-run").scrollIntoView({ block: "start" })`);
  };
  const words = (selector) => run(`document.querySelector(${JSON.stringify(selector)})?.innerText.replace(/\\s+/g, " ").trim() ?? ""`);
  const active = (code) => run(`document.activeElement === ${code}`);
  const focus = (code) => run(`${code}.focus()`);
  const dialog = "dialog[open]";
  const closed = () => wait(`!document.querySelector("${dialog}")`, "the dialog closed");
  /** The browser's own clipboard isn't there in a hidden window: what the page gives it is kept instead. */
  const clipboard = () => run(`Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (text) => { window.copied = text; } } }); void 0`);
  /** What the page sends the engine, from here on; `refuse` answers the next one in its place. */
  const watch = () =>
    run(`(() => { const real = window.fetch; window.posted = []; window.refuse = null;
      window.fetch = (input, init = {}) => {
        if ((init.method ?? "GET") === "GET") return real(input, init);
        window.posted.push({ to: new URL(String(input), location.href).pathname, body: String(init.body ?? "") });
        if (!window.refuse) return real(input, init);
        const error = window.refuse; window.refuse = null;
        return Promise.resolve(new Response(JSON.stringify({ error }), { status: 409, headers: { "content-type": "application/json" } }));
      }; void 0; })()`);
  const posted = () => run("window.posted.slice()");

  if (parts.includes("turns")) {
    await open({ web: "this", replies: true });
    await focused();
    await ask({ step: "conversation-begin" });
    const edit = button("Edit limit", ".team-turns");
    const info = `document.querySelector('[aria-label="What counts as a turn?"]')`;
    const number = `document.querySelector("${dialog} input")`;
    const save = `[...document.querySelectorAll("${dialog} button")].find((b) => b.textContent.trim() === "Save limit")`;
    const limit = async () => (await ask({ step: "conversation-run" })).turnLimit;

    await each("turns-1-of-30", side, async (name) => {
      const said = await words(".team-turns");
      check(said.includes("1 / 30 used") && said.includes("29 left"), `${name}: the turns read "${said}"`);
    });
    await verify(async () => {
      await room();
      await side();
      // What a turn is, by keyboard alone, and back to the button it was asked from.
      await focus(info);
      await tap("Enter", "\r");
      await wait(`document.querySelector("${dialog}")`, "what counts as a turn");
      const about = await words(dialog);
      check(/Your messages?[^.]*0 turns/i.test(about), `The explanation says of the owner's messages: ${about}`);
      check(/queued[^.]*0 turns/i.test(about) || /waits?[^.]*0 turns/i.test(about), `The explanation says of a queued wake-up: ${about}`);
      await shot("turns-info");
      await tap("Escape");
      await closed();
      check(await active(info), "Closing the explanation doesn't return to its button");
    });
    if (!pictures) {
      const opens = async () => {
        await side();
        await focus(edit);
        await tap("Enter", "\r");
        await wait(number, "the turn limit's field");
        await sleep(100);
      };
      await each("limit-dialog", opens, async (name) => {
        check(await active(number), `${name}: the dialog doesn't start in its field`);
        for (const code of [number, save]) {
          await run(`${code}.scrollIntoView({ block: "nearest" })`);
          check(await pressable(code), `${name}: a control of the dialog can't be reached: ${code}`);
        }
        await run(`${number}.scrollIntoView({ block: "center" })`);
      });
      await room();
      await watch();
      await opens();
      check((await run(`${number}.value`)) === "30", "The dialog doesn't start with the limit as it stands");
      check(await run(`${save}.disabled`), "A limit that stands can be saved again");
      for (const by of [10, 30, 50, 100]) {
        const was = Number(await run(`${number}.value`));
        await click(button(`+${by}`, dialog));
        check(Number(await run(`${number}.value`)) === was + by, `+${by} doesn't add ${by}`);
      }
      await click(`document.querySelector('${dialog} [aria-label^="Increase"]')`, "Increase");
      check((await run(`${number}.value`)) === "221", "The stepper doesn't add one");
      check((await words(dialog)).includes("220"), "The preview doesn't say how many turns would be left");
      for (const wrong of ["1001", "0", "12.5", ""]) {
        await type(number, wrong, "the turn limit");
        await sleep(60);
        check(await run(`${save}.disabled`), `"${wrong}" can be saved as a limit`);
      }
      // The run goes on while the dialog is open: the least limit and what would be left follow it.
      await type(number, "6", "the turn limit");
      await sleep(60);
      check(!(await run(`${save}.disabled`)), "6 can't be saved with one turn used");
      await ask({ step: "conversation-turns", used: 8 });
      await wait(`${save}.disabled && ${number}.min === "8"`, "the least limit, after more turns were used");
      check((await run(`${number}.value`)) === "6", "What was typed changed with the turns used");
      await shot("limit-dialog-turns-moved");
      // A save the engine refuses changes nothing, and the number stays to be tried again.
      await type(number, "45", "the turn limit");
      await run(`window.refuse = "The run changed meanwhile."; void 0`);
      await focus(number);
      await tap("Enter", "\r");
      await wait(says("The run changed meanwhile.", dialog), "the refusal, in the dialog");
      check((await run(`${number}.value`)) === "45", "A refused save loses the number");
      check((await limit()) === 30, "A refused save changed the limit");
      await shot("limit-dialog-refused");
      await wait(`!${save}.disabled`, "saving once more");
      await focus(number);
      await tap("Enter", "\r");
      await closed();
      await wait(says("8 / 45 used", ".team-turns"), "the new limit, on the page");
      check((await limit()) === 45, "The saved limit isn't the run's");
      check(await active(edit), "Saving doesn't return to the button");
      const sent = (await posted()).filter((p) => p.to.includes("/runs"));
      check(sent.length === 2 && sent.every((p) => p.body.includes('"action":"limit"')), `Saving a limit sent something else: ${JSON.stringify(sent)}`);
      await opens();
      await type(number, "90", "the turn limit");
      await tap("Escape");
      await closed();
      check((await limit()) === 45 && (await active(edit)), "Escape saves, or doesn't return to the button");
      // It can be lowered again, and the pictures go on at 30.
      await opens();
      await type(number, "30", "the turn limit");
      await click(save, "Save limit");
      await closed();
    }
    const top = await limit();
    await ask({ step: "conversation-turns", used: top - 2 });
    await each("turns-near-limit", side, async (name) => check((await words(".team-turns")).includes("2 turns left"), `${name}: that few turns are left isn't said`));
    await ask({ step: "conversation-turns", used: top });
    await each("turns-exhausted", side, async (name) => {
      const said = await words(".team-turns");
      check(/No turns left\./.test(said) && /messages/i.test(said) && /wake-ups/i.test(said), `${name}: at the limit the page says "${said}"`);
      for (const act of ["Pause", "Stop run…", "Stop run", "Stop"]) if (await run(`Boolean(${button(act, ".team-run")})`)) return;
      check(false, `${name}: neither Pause nor Stop is there at the limit`);
    });
    await verify(async () => {
      // The run ends while its limit is being changed: that is said in the dialog, and the keyboard isn't lost.
      await room();
      await side();
      await focus(edit);
      await tap("Enter", "\r");
      await wait(number, "the turn limit's field");
      await ask({ step: "conversation-end" });
      await wait(says("This run has ended", dialog), "the end of the run, in the dialog");
      check(!(await run(`Boolean(${number} || ${save})`)), "The limit of a run that ended can still be typed or saved");
      check(await run(`Boolean(document.activeElement?.closest("${dialog}"))`), "The run's end takes the keyboard out of the dialog");
      await shot("limit-dialog-run-ended");
      await tap("Escape");
      await closed();
      check(await active(`document.querySelector(".team-turns h3")`), "With the button gone, closing doesn't return to the heading of the turns");
    });
  }

  if (parts.includes("background")) {
    await open({ web: "this", replies: true });
    await focused();
    await ask({ step: "conversation-begin" });
    await ask({ step: "conversation-notices", which: "first" });
    const toEnd = () => run(`${scroller}.scrollTop = ${scroller}.scrollHeight`);
    const event = (n) => `document.querySelectorAll(".team-event")[${n}]`;
    /** What is seen of a row that is closed holds nothing only a machine reads. */
    const clean = async (name) => {
      const rows = await run(`[...document.querySelectorAll(".team-event > summary")].map((s) => s.innerText.replace(/\\s+/g, " ").trim())`);
      for (const text of rows) check(!/[<>]|toolu_|task-id|AppData|[A-Za-z]:\\/.test(text), `${name}: a closed row reads "${text}"`);
      check(!(await run(`[...document.querySelectorAll(".team-line--owner")].some((li) => li.textContent.includes("task-id"))`)), `${name}: a notification is shown as the owner's`);
      return rows;
    };
    await each("background-completed", toEnd, async (name) => {
      const rows = await clean(name);
      check(rows.length === 1 && rows[0].startsWith("Background task completed") && rows[0].includes("Wait for main's tests"), `${name}: ${JSON.stringify(rows)}`);
      check(await run(says("All tests passed", ".team-talk")), `${name}: the agent's own reply isn't there`);
    });
    await verify(async () => {
      await room();
      await toEnd();
      await focus(`${event(0)}.querySelector("summary")`);
      await tap("Enter", "\r");
      await wait(`${event(0)}.open`, "the row, opened by keyboard");
      const said = await words(".team-event");
      check(said.includes("exit code 0") && !/tests? passed/i.test(said), `The opened row reads "${said}"`);
      await shot("background-opened");
      await focus(button("View raw notification", ".team-event"));
      await tap("Enter", "\r");
      await wait(`document.querySelector("${dialog} pre")`, "the raw notification");
      check((await run(`document.querySelector("${dialog} pre").textContent`)) === texts.completed, "The raw notification isn't the record's text");
      await shot("background-raw");
      await tap("Escape");
      await closed();
      check(await active(button("View raw notification", ".team-event")), "Closing the raw notification doesn't return to its button");
    });
    await ask({ step: "conversation-notices", which: "others" });
    await each("background-outcomes", toEnd, async (name) => {
      const rows = await clean(name);
      const titles = ["completed", "failed", "stopped", "update", "update"];
      check(rows.length === 5 && rows.every((text, i) => text.startsWith(`Background task ${titles[i]}`)), `${name}: ${JSON.stringify(rows)}`);
    });
    await verify(async () => {
      await ask({ step: "conversation-pasted" });
      await room();
      await wait(says("was there something you wanted", ".team-talk").replace("was there", "Was there"), "the pasted text's answer");
      check((await run(`document.querySelectorAll(".team-event").length`)) === 5, "Text pasted by a person is shown as a background task");
    });
  }

  if (parts.includes("messages")) {
    await open({ web: "this", replies: true });
    await focused();
    await ask({ step: "conversation-begin" });
    await ask({ step: "propose" });
    await room();
    const before = await ask({ step: "conversation-run" });
    check(before.plans !== null, "No plan waits for the owner");
    const bubble = (n = -1) => `[...document.querySelectorAll(".team-line--owner")].at(${n})`;
    const write = async (text) => {
      const count = await run(`document.querySelectorAll(".team-line--owner").length`);
      await type(composer, text, "the composer");
      await click(send, "the button that sends");
      await wait(`document.querySelectorAll(".team-line--owner").length > ${count} && !document.querySelector(".team-line--owner[data-state=sending]")`, "the message, sent");
    };
    await write("Before you start on the plan, please look at the sign-up page once more.");
    await verify(async () => {
      const line = await run(`${bubble()}.querySelector(".team-sent > summary").innerText.replace(/\\s+/g, " ").trim()`);
      check(/^\d{1,2}:\d\d\s?([AP]M)? ?· Delivered/.test(line), `The line under a short message reads "${line}"`);
      check(await run(`(() => { const s = ${bubble()}.querySelector(".team-sent > summary"); return s.offsetHeight <= 36; })()`), "The line under a short message takes more than a line");
    });
    await ask({ step: "conversation-says", text: "I will. Anything in particular?" });
    const show = (block) => run(`${bubble()}.scrollIntoView({ block: "${block}" })`);
    await each("message-short", () => show("end"));
    await watch();
    await write(long);
    await verify(async () => {
      const sent = (await posted()).at(-1);
      check(sent && Object.values(JSON.parse(sent.body)).includes(long), "What was sent isn't what was written, character for character");
    });
    const more = `${bubble()}.querySelector(".rich-fold > button")`;
    await each("message-long", () => show("start"), async (name) => {
      const it = await run(`(() => {
        const li = ${bubble()}, box = li.querySelector(".team-bubble"), items = [...li.querySelectorAll("ol > li")];
        const lefts = items.map((el) => { const range = document.createRange(); range.selectNodeContents(el); return new Set([...range.getClientRects()].filter((r) => r.width > 2 && r.height < 40).map((r) => Math.round(r.left))); });
        const probe = document.createElement("span"); probe.textContent = "The hint under the field wraps onto a second line there, which is fine, but"; probe.style.cssText = "position:absolute;visibility:hidden;white-space:nowrap";
        (box.querySelector("p") ?? box).append(probe); const chars = probe.textContent.length, wide = probe.getBoundingClientRect().width; probe.remove();
        const p = box.querySelector("p"), root = document.documentElement;
        return { items: items.length, starts: items.map((el) => getComputedStyle(el).listStylePosition), bold: Boolean(box.querySelector("strong")), code: Boolean(box.querySelector("code")), fence: Boolean(box.querySelector("pre")),
          line: (p.getBoundingClientRect().width / wide) * chars, page: [root.scrollWidth, root.clientWidth], feed: [${scroller}.scrollWidth, ${scroller}.clientWidth], expanded: li.querySelector(".rich-fold > button")?.getAttribute("aria-expanded"), firsts: lefts.map((s) => Math.min(...s)) };
      })()`);
      check(it.items === 8 && it.starts.every((s) => s === "outside") && it.bold && it.code && it.fence, `${name}: ${JSON.stringify(it)}`);
      check(new Set(it.firsts).size === 1, `${name}: the items' lines don't start at one place: ${it.firsts}`);
      check(it.line <= 76, `${name}: about ${Math.round(it.line)} characters fit in a line`);
      check(it.page[0] === it.page[1] && it.feed[0] === it.feed[1], `${name}: something scrolls sideways: ${JSON.stringify([it.page, it.feed])}`);
      check(it.expanded === "false", `${name}: no "Show more" that says it is closed`);
      // Open and closed again by keyboard, with the message where it stood.
      const at = () => run(`${bubble()}.getBoundingClientRect().top`);
      for (const [act, expanded] of [["Show more", "true"], ["Show less", "false"]]) {
        await run(`${more}.scrollIntoView({ block: "nearest" })`);
        if (act === "Show less") await run(`${scroller}.scrollTop -= Math.max(0, ${scroller}.getBoundingClientRect().top - ${bubble()}.getBoundingClientRect().top - 120)`);
        await run(`${more}.focus({ preventScroll: true })`);
        await sleep(80);
        const was = await at();
        await tap("Enter", "\r");
        await sleep(120);
        const moved = Math.abs((await at()) - was);
        check((await run(`${more}.getAttribute("aria-expanded")`)) === expanded, `${name}: ${act} doesn't work by keyboard`);
        // Folding may leave the message above the view, or the feed shorter than the view needs. Then it moves by the
        // least that shows its button, or that the end of the feed asks for, and by nothing else.
        const least = act === "Show less" && (await run(`(() => { const v = ${scroller}, r = v.getBoundingClientRect(), b = ${more}.getBoundingClientRect(); return Math.abs(b.top - r.top) <= 2 || v.scrollHeight - v.scrollTop - v.clientHeight <= 1; })()`));
        if (moved > 1) console.log(`${name}: ${act} moved the message by ${Math.round(moved)}px`);
        check(moved <= 1 || least, `${name}: ${act} moves the message by ${moved}px`);
      }
      await show("start");
    });
    // Reading back while replies arrive: the place is kept, the button says how many, and it lies over nothing.
    for (let n = 1; n <= 3; n++) await ask({ step: "conversation-says", text: `Point ${n} is done. I kept the wording of the page as it was, and noted what I left out.` });
    let round = 3;
    await each(
      "scrollback",
      async () => {
        await run(`${scroller}.scrollTop = 40`);
        await sleep(150);
        const was = await run(`${scroller}.scrollTop`);
        await ask({ step: "conversation-says", text: `Point ${++round} is done.` });
        await wait(says(`Point ${round} is done.`, ".team-talk"), "the new reply");
        await sleep(150);
        check((await run(`${scroller}.scrollTop`)) === was, `Reply ${round} moved a reader who reads back`);
      },
      async (name) => {
        const over = await run(`(() => {
          const b = document.querySelector(".team-latest button"); if (!b) return ["no button"];
          const r = b.getBoundingClientRect(), hit = (q) => r.left < q.right - 1 && r.right > q.left + 1 && r.top < q.bottom - 1 && r.bottom > q.top + 1;
          const view = ${scroller}.getBoundingClientRect(), found = [];
          const walk = document.createTreeWalker(document.querySelector(".team-main"), NodeFilter.SHOW_TEXT);
          for (let n = walk.nextNode(); n; n = walk.nextNode()) {
            if (!n.nodeValue.trim() || b.contains(n) || n.parentElement.closest(".ui-visually-hidden, .sr-only")) continue;
            const range = document.createRange(); range.selectNodeContents(n);
            const inFeed = ${scroller}.contains(n);
            // Of a line the conversation's own edge cuts, only what is drawn counts: the rest of it is under nothing.
            const drawn = (q) => (inFeed ? { left: q.left, right: q.right, top: Math.max(q.top, view.top), bottom: Math.min(q.bottom, view.bottom) } : q);
            for (const q of range.getClientRects()) if (q.width > 1 && drawn(q).bottom > drawn(q).top && hit(drawn(q))) found.push(n.nodeValue.trim().slice(0, 40));
          }
          for (const el of document.querySelectorAll(".team-main :is(button, summary, textarea, a)")) if (el !== b && el.checkVisibility() && hit(el.getBoundingClientRect())) { const q = el.getBoundingClientRect(); if (!${scroller}.contains(el) || (q.bottom > view.top && q.top < view.bottom)) found.push(el.textContent.slice(0, 40) || el.tagName); }
          return found;
        })()`);
        check(!over.length, `${name}: "Jump to latest" lies over ${over.slice(0, 4).join(" | ")}`);
        check(await pressable(send), `${name}: the button that sends can't be reached`);
      },
    );
    await each("plan-waits", async () => {
      await run(`${scroller}.scrollTop = ${scroller}.scrollHeight`);
      if (await run(`document.querySelector(".team").dataset.side === "inline"`)) return;
      await click(`document.querySelector('.team-main-head [aria-label^="Show the overview"]')`, "the overview's button");
      await sleep(150);
    });
    await verify(async () => {
      const after = await ask({ step: "conversation-run" });
      check(after.plans === before.plans && after.runs === before.runs && after.state === before.state && after.turnsUsed === before.turnsUsed, `Messages changed the run or its plan: ${JSON.stringify([before, after])}`);
      // Copied as it was written, and refused messages keep their words and are never called delivered.
      await clipboard();
      await run(`${bubble()}.querySelector(".team-sent").open = true`);
      await sleep(100);
      await click(`[...${bubble()}.querySelectorAll("button")].find((b) => b.textContent.trim() === "Copy message")`, "Copy message");
      await wait("window.copied !== undefined", "the copy");
      check((await run("window.copied")) === long, "What is copied isn't what was written, character for character");
      // A browser that refuses is said to have, on the same button.
      await run(`navigator.clipboard.writeText = async () => { throw new Error("refused"); }; void 0`);
      await click(`[...${bubble()}.querySelectorAll("button")].find((b) => ["Copied", "Copy message"].includes(b.textContent.trim()))`, "Copy message, once more");
      await wait(`[...${bubble()}.querySelectorAll("button")].some((b) => b.textContent.trim() === "Couldn't copy")`, "that nothing was copied");
      await wait(`[...${bubble()}.querySelectorAll("button")].some((b) => b.textContent.trim() === "Copy message")`, "the copy button, as it was");
      await run(`${bubble()}.scrollIntoView({ block: "end" })`);
      await shot("message-details");
      await watch();
      await ask({ step: "threads-refuse", on: true });
      await type(composer, texts.plain, "the composer");
      await click(send, "the button that sends");
      await wait(`["failed", "refused"].includes(${bubble()}.dataset.state)`, "the refused message");
      const refused = await run(`${bubble()}.innerText`);
      check(!/\bDelivered\b/.test(refused) && /Not (delivered|sent)/.test(refused), `A refused message reads "${refused}"`);
      check((await run(`${bubble()}.querySelector(".team-bubble").innerText.trim()`)) === texts.plain, "Plain text loses its line breaks");
      await run(`${bubble()}.scrollIntoView({ block: "end" })`);
      await shot("message-refused");
      await ask({ step: "threads-refuse", on: false });
      await click(`[...${bubble()}.querySelectorAll("button")].find((b) => b.textContent.startsWith("Send"))`, "Send again");
      await wait(`${bubble()}.dataset.state === "started"`, "the message, sent again");
      const bodies = (await posted()).map((p) => JSON.parse(p.body)).filter((b) => Object.values(b).includes(texts.plain));
      check(bodies.length === 2, "Sending again sends other characters than were written");
      // Behind an earlier turn it is queued, and says so.
      await ask({ step: "feedback-hold" });
      await write("One more thing, when you have a moment.").catch(() => {});
      const queued = await run(`${bubble()}.querySelector(".team-sent > summary").innerText`);
      check(!/\bDelivered\b/.test(queued), `A message that waits reads "${queued}"`);
      await run(`${bubble()}.scrollIntoView({ block: "end" })`);
      await shot("message-queued");
      await ask({ step: "feedback-let-in" });
    });
  }
};
