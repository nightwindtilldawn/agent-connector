// A large project in the Team room (docs/adr/0012-project-coordinator-and-team-conversation.md, "Layout").
// Run with capture.mjs --only room --room large. Every request goes to the private, synthetic engine: forty
// workstreams and six hundred sessions beside the world's own four, two agents by turns, and every title shared by two
// sessions of one agent in its workstream. What is checked: the column is a list of workstreams until the owner opens
// one, a search finds a session by workstream, agent, name and id, two sessions of one name are told apart by their
// ids, and a message goes to the one session the composer names and to no other, also from an agent's group.
module.exports = async ({ ask, open, room, run, wait, check, shot, size, zoom, fits, click, tap, type, button, labelled, says, composer, sleep, THEMES }) => {
  const STREAMS = 40;
  const EACH = 15;
  const wide = [1440, 900];
  const TO = ".team-compose-to";
  const SEARCH = `document.querySelector(".team-rail input[type=search]")`;
  const FOLDED = `document.querySelectorAll('.team-rail [aria-label^="Show the "][aria-expanded=false]').length`;
  const drawn = () => run(`document.querySelectorAll('.team-rail [aria-label^="Open the conversation of"]').length`);
  /** The session rows the column lists now: their name, and what tells two of one name apart. */
  const listed = () =>
    run(`[...document.querySelectorAll(".team-rail .team-rail-sessions .ui-list-row-main")].filter((b) => b.querySelector(".team-name")).map((b) => ({ name: b.querySelector(".team-name-label").textContent, mark: b.querySelector(".team-name-mark")?.textContent.replace(/[ ·…]/g, "") ?? "" }))`);
  const rowOf = (mark) => `[...document.querySelectorAll(".team-rail .team-rail-sessions .ui-list-row-main")].find((b) => b.querySelector(".team-name-mark")?.textContent.includes(${JSON.stringify(mark)}))`;
  /** A search as a person types it, and how long the column took to show what it found. */
  const search = (text) =>
    run(`(async () => {
      const input = ${SEARCH};
      const began = performance.now();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, ${JSON.stringify(text)});
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
      return performance.now() - began;
    })()`);
  /**
   * Who the message goes to can be told from its twin before Send is pressed: the start of its id is drawn whole in
   * the row over the field, under nothing and over nothing, with "Change" beside it, and the button that sends is
   * whole and under nothing.
   */
  const named = async (where, id) => {
    const found = await run(`(() => {
      const row = document.querySelector(${JSON.stringify(TO)});
      const mark = row?.querySelector(".team-name-mark");
      const send = document.querySelector(".team-compose .ui-composer-acts > :last-child");
      if (!row || !mark || !send) return { missing: true };
      const box = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom }; };
      const inside = (a, b) => a.left >= b.left - 0.5 && a.right <= b.right + 0.5 && a.top >= b.top - 0.5 && a.bottom <= b.bottom + 0.5;
      const meet = (a, b) => a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5;
      const m = box(mark);
      // Every box that cuts what is in it, from the id up to the row.
      const cut = [];
      for (let el = mark; el && el !== row.parentElement; el = el.parentElement)
        if (getComputedStyle(el).overflowX !== "visible" && !inside(m, box(el))) cut.push(el.className || el.tagName);
      const others = [...row.querySelectorAll(".team-name-label, .team-to-line, .ui-badge, button, .ui-avatar")].filter((el) => !el.contains(mark) && !mark.contains(el));
      const over = others.filter((el) => meet(m, box(el))).map((el) => el.className || el.tagName);
      const at = (r) => document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2);
      const s = box(send);
      return {
        text: mark.textContent,
        cut,
        over,
        seen: mark.contains(at(m)) || at(m) === mark,
        under: (() => { const el = at(m); return el ? (el.className || el.tagName) + " " + JSON.stringify(m) : "nothing " + JSON.stringify(m); })(),
        change: [...row.parentElement.querySelectorAll("button")].some((b) => b.textContent.trim() === "Change" && b.getBoundingClientRect().width > 0 && inside(box(b), { left: 0, top: 0, right: innerWidth, bottom: innerHeight })),
        send: inside(s, { left: 0, top: 0, right: innerWidth, bottom: innerHeight }) && (send.contains(at(s)) || at(s) === send),
      };
    })()`);
    check(!found.missing, `${where}: no recipient row with an id and a button that sends`);
    if (found.missing) return;
    check(found.text.includes(id.slice(0, 4)), `${where}: the row names ${found.text}, not the session ${id.slice(0, 8)}`);
    check(found.cut.length === 0, `${where}: the recipient's id is cut by ${found.cut.join(", ")}`);
    check(found.over.length === 0, `${where}: the recipient's id is drawn over ${found.over.join(", ")}`);
    check(found.seen, `${where}: something is drawn over the recipient's id (${found.under})`);
    check(found.change, `${where}: "Change" isn't whole beside the recipient`);
    check(found.send, `${where}: the button that sends is cut or under something`);
  };
  const send = async (text, what) => {
    await type(composer, text, what);
    await click(button("Send", ".team-compose"), `Send, ${what}`);
    await wait(`${composer}.value === ""`, `${what}, sent`);
  };

  await open({ web: "this", replies: true });
  const made = await ask({ step: "large-begin", streams: STREAMS, each: EACH });
  check(made.sessions.length === STREAMS * EACH, `The world made ${made.sessions.length} sessions`);
  console.log(`Large project: ${made.streams.length} workstreams and ${made.sessions.length} more sessions, each given a part by the engine, in ${made.ms} ms.`);
  /** Stream 17's Codex sessions that are both called "Review part 2": the tenth and the twelfth of its fifteen. */
  const at = 16;
  const twins = [9, 11].map((n) => made.sessions[at * EACH + n]);
  const idOf = (key) => key.slice(key.indexOf(":") + 1);

  // ---- the column is a list of workstreams: no session of a folded one is drawn ----
  await room();
  await wait(`${FOLDED} === ${STREAMS}`, "every workstream in the column, folded");
  const ready = await run("performance.now()");
  const atFirst = await drawn();
  check(atFirst <= 8, `With every workstream folded the column drew ${atFirst} sessions`);
  check(await run(`Boolean(${SEARCH})`), "A project of hundreds of sessions has no search");
  const nodes = await run(`document.querySelectorAll(".team-rail *").length`);
  console.log(`Large project: the room was ready ${Math.round(ready)} ms after the page began; the column has ${nodes} elements and ${atFirst} session rows.`);
  check(ready < 8000, `The room took ${Math.round(ready)} ms to show a project of ${made.sessions.length} sessions`);
  for (const theme of THEMES) {
    await room("", theme);
    await wait(`${FOLDED} === ${STREAMS}`, "every workstream in the column, folded");
    await fits(`large-folded-${theme}`);
    await shot(`large-folded-${theme}-1440x900`);
  }
  await room();
  await wait(`${FOLDED} === ${STREAMS}`, "every workstream in the column, folded");

  // ---- a search by workstream, agent and name leaves the two sessions of that name, told apart by their ids ----
  const took = [];
  took.push(await search("stream 17 codex part 2"));
  await wait(`document.querySelectorAll(".team-rail .team-rail-sessions .ui-list-row-main .team-name").length === 2`, "the two sessions the search found");
  const found = await listed();
  check(await run(says("2 of 7", ".team-rail-provider")), "A filtered group should show the matches and the full conversation size");
  check(found.every((f) => f.name.includes("Review part 2")), `The search found: ${found.map((f) => f.name).join(" | ")}`);
  check(found[0].mark && found[1].mark && found[0].mark !== found[1].mark, `Two sessions of one name aren't told apart: ${JSON.stringify(found)}`);
  check(found.every((f) => twins.some((key) => idOf(key).startsWith(f.mark))), `What tells them apart isn't the start of their ids: ${JSON.stringify(found)}`);
  await shot("large-search-light-1440x900");
  // By its id alone, as the owner copies it from a receipt.
  took.push(await search(idOf(twins[1]).slice(0, 8)));
  await wait(`document.querySelectorAll(".team-rail .team-rail-sessions .ui-list-row-main .team-name").length === 1`, "the one session an id finds");
  took.push(await search("nothing-is-called-this"));
  await wait(says("No workstream or session matches.", ".team-rail"), "a search that finds nothing");
  took.push(await search("stream 17 codex part 2"));
  await wait(`document.querySelectorAll(".team-rail .team-rail-sessions .ui-list-row-main .team-name").length === 2`, "the two sessions again");
  console.log(`Large project: a search showed its result in ${took.map((ms) => Math.round(ms)).join(", ")} ms.`);
  check(Math.max(...took) < 1000, `A search took ${Math.round(Math.max(...took))} ms`);

  // ---- one of them selected: the composer names that session, and a message reaches it and nobody else ----
  await run(`(() => { const real = window.fetch; window.replies = []; window.fetch = (input, init = {}) => { if ((init.method ?? "GET") === "POST" && /\\/reply$/.test(String(input))) window.replies.push(String(input)); return real(input, init); }; })()`);
  const first = found.find((f) => idOf(twins[0]).startsWith(f.mark));
  await click(rowOf(first.mark), "the first of the two");
  await wait(`${composer}?.getAttribute("aria-label")?.includes("Review part 2")`, "the composer writing to the session that was selected");
  for (const part of ["Review part 2", first.mark, "Codex", "Stream 17"]) check(await run(says(part, TO)), `The recipient row doesn't say ${part}: ${await run(`document.querySelector(${JSON.stringify(TO)})?.textContent`)}`);
  await send("Is the regression list complete?", "a message to the first of the two");
  let reached = await ask({ step: "large-reached" });
  check(JSON.stringify(reached) === JSON.stringify([twins[0]]), `One message to one session reached ${JSON.stringify(reached)}`);
  check((await run("window.replies.length")) === 1, `One message made ${await run("window.replies.length")} deliveries`);
  for (const theme of THEMES) {
    if (theme !== "light") {
      // Read again, the room is where it was: the same session is selected.
      await room("", theme);
      await wait(`${FOLDED} > 0`, "the room in the other theme");
      await wait(`${composer}?.getAttribute("aria-label")?.includes("Review part 2")`, "the composer writing to the session that was selected");
    }
    await fits(`large-session-${theme}`);
    await shot(`large-session-${theme}-1440x900`);
  }
  // The room read again is where it was: the session is still selected, and its workstream is the one that is open.
  await room();
  await wait(`${FOLDED} === ${STREAMS - 1}`, "every workstream but the selected session's, folded");
  await wait(`${composer}?.getAttribute("aria-label")?.includes("Review part 2")`, "the composer writing to the same session after the room was read again");
  check(await run(says(first.mark, TO)), "After the room was read again the recipient row names another session");
  await run(`(() => { const real = window.fetch; window.replies = []; window.fetch = (input, init = {}) => { if ((init.method ?? "GET") === "POST" && /\\/reply$/.test(String(input))) window.replies.push(String(input)); return real(input, init); }; })()`);

  // ---- an agent's group: one conversation of its sessions, and still one recipient, which the owner can change ----
  const group = `document.querySelector('.team-rail [data-stream=${JSON.stringify(made.streams[at])}]')`;
  const unfold = async () => {
    await wait(group, "Stream 17 in the column");
    if (await run(`Boolean(${group}.querySelector('[aria-label^="Show the "]'))`)) await click(`${group}.querySelector('[aria-label^="Show the "]')`, "Stream 17, opened");
  };
  await unfold();
  await wait(`${group}.querySelectorAll(".team-rail-provider").length === 2`, "the two agents of Stream 17");
  const opened = await drawn();
  check(opened <= EACH + 8, `With one workstream open the column drew ${opened} sessions`);
  await click(`[...${group}.querySelectorAll(".team-rail-provider > .ui-list-row .ui-list-row-main")].find((b) => b.textContent.includes("Codex"))`, "Codex in Stream 17");
  await wait(says("Codex", ".team-main h1"), "the agent's sessions as one conversation");
  // This world writes no conversation of their own for these seven, so none can be read: that is said in one line,
  // and which sessions they are is a press away. The conversation under it keeps its room.
  const NOTES = ".team-own-notes";
  await wait(says("What 7 of these sessions said in their own conversations couldn't be read just now.", NOTES), "one line for the seven that couldn't be read");
  check((await run(`document.querySelectorAll(".team-own-notes details:not([open])").length`)) === 1, "The sessions that couldn't be read aren't folded into one line");
  await click(`document.querySelector(".team-own-notes summary")`, "which sessions couldn't be read");
  await wait(`document.querySelectorAll(".team-own-notes details[open] p").length === 7`, "the seven, each named");
  check((await run(`[...document.querySelectorAll(".team-own-notes details[open] button")].filter((b) => b.textContent.trim() === "Open its conversation").length`)) === 7, "A session that couldn't be read has no way to its conversation");
  await click(`document.querySelector(".team-own-notes summary")`, "the seven, folded again");
  const before =await run(`document.querySelector(${JSON.stringify(TO)})?.textContent`);
  check(/Review part|Choose/.test(before), `An agent's group names no one session to write to: ${before}`);
  check(!/sessions?\b.*\ball\b|everyone|every session/i.test(before), `An agent's group is offered as a recipient: ${before}`);
  await click(button(/Choose one session/.test(before) ? "Choose" : "Change", ".team-compose"), "Change");
  await wait(says("Only the session you choose receives the message.", "dialog[open]"), "the picker");
  const offered = await run(`document.querySelectorAll("dialog[open] .team-pick .ui-list-row-main").length`);
  // The one it suggests is one of the agent's own. The picker offers the workstream's sessions, and no other's.
  check(/Choose one session/.test(before) || (before.includes("Codex") && before.includes("Stream 17")), `An agent's group suggests a session that isn't one of its own: ${before}`);
  check(offered === EACH, `From an agent's group in a workstream of ${EACH} sessions the picker offers ${offered}`);
  const PICK = `[...document.querySelectorAll("dialog[open] label")].find((l) => l.textContent.trim() === "Search sessions")`;
  await wait(PICK, "the picker's search");
  await shot("large-picker-light-1440x900");
  await type(`document.getElementById(${PICK}.htmlFor)`, idOf(twins[1]).slice(0, 8), "the other one's id, in the picker");
  await wait(`document.querySelectorAll("dialog[open] .team-pick .ui-list-row-main").length === 1`, "the one session the id finds");
  await click(`document.querySelector("dialog[open] .team-pick .ui-list-row-main")`, "the other of the two");
  await wait(`!document.querySelector("dialog[open]") && ${says(idOf(twins[1]).slice(0, 4), TO)}`, "the composer writing to the session that was picked");
  await send("Please confirm the mobile cases too.", "a message from the agent's group");
  reached = await ask({ step: "large-reached" });
  check(JSON.stringify(reached) === JSON.stringify(twins), `Two messages to two sessions reached ${JSON.stringify(reached)}`);
  check((await run("window.replies.length")) === 1, `A message from an agent's group made ${await run("window.replies.length")} deliveries`);
  for (const theme of THEMES) {
    if (theme !== "light") {
      await room("", theme);
      await wait(`${FOLDED} > 0`, "the room in the other theme");
      await wait(says("Codex", ".team-main h1"), "the agent's sessions as one conversation");
    }
    // Keep the chosen workstream in view at both ends of the inline rail's width range.
    await unfold();
    for (const [width, rail] of [[1520, 280], [1000, 220]]) {
      await size([width, 1040]);
      await sleep(200);
      await wait(`[...${group}.querySelectorAll("img")].every(i => i.complete && i.naturalWidth)`, "loaded agent marks");
      await run(`(() => {
        const stream = ${group}, body = stream.closest(".team-rail-body");
        // A simulated click can scroll the outer shell. Keep the project header and composer in the frame.
        for (let node = body.parentElement; node; node = node.parentElement) node.scrollTop = 0;
        body.scrollTop += stream.getBoundingClientRect().top - body.getBoundingClientRect().top;
      })()`);
      await sleep(300);
      const actual = await run('document.querySelector(".team-rail").offsetWidth');
      check(await run('document.querySelector(".team-rail-head").getBoundingClientRect().top >= 0'), "The project heading scrolled out of view");
      check(actual === rail, `Expected a ${rail}px column, got ${actual}px`);
      await fits(`large-rail-${theme}-${rail}`);
      await shot(`large-rail-${theme}-${rail}`);
    }
    await size(wide);
    // The preview limit is local to one agent. Enter reveals the first omitted session and keeps keyboard focus there.
    const members = (i) => `${group}.querySelectorAll(".team-rail-members")[${i}]`;
    const rows = (i) => `${members(i)}.querySelectorAll(".ui-list-row-main")`;
    check(await run(`${rows(0)}.length === 5 && ${rows(1)}.length === 5`), "Each agent should start with its own five sessions");
    await run(`${members(0)}.querySelector("button[aria-label^='Show 3 more']").focus()`);
    await tap("Enter", "\r");
    await wait(`${rows(0)}.length === 8 && document.activeElement === ${rows(0)}[5]`, "focus on the first newly shown session");
    check(await run(`${rows(1)}.length === 5`), "Expanding one agent expanded another");
    await search("stream 17");
    await wait(`${rows(1)}.length === 7`, "search showing all sessions of the other agent");
    await search("");
    await wait(`${rows(0)}.length === 8 && ${rows(1)}.length === 5`, "the same agent expanded after search");
    // Wide, then enlarged, then narrow with the column opened over the conversation.
    for (const factor of [1, 1.5, 2]) {
      await zoom(factor);
      await sleep(200);
      await fits(`large-group-${theme}-${factor * 100}`);
      await shot(`large-group-${theme}-1440x900${factor === 1 ? "" : `-${factor * 100}`}`);
    }
    await zoom(1);
    // One of two sessions with the same long name is who the message goes to. At the app's smallest window, and at
    // what that is at 150 and at 200 percent, its id still tells it from the other before Send is pressed.
    await click(button("Change", ".team-compose"), "Change, for the twin");
    await wait(PICK, "the picker's search");
    await type(`document.getElementById(${PICK}.htmlFor)`, idOf(twins[1]).slice(0, 8), "the twin's id, in the picker");
    await wait(`document.querySelectorAll("dialog[open] .team-pick .ui-list-row-main").length === 1`, "the one session the id finds");
    await click(`document.querySelector("dialog[open] .team-pick .ui-list-row-main")`, "the twin");
    await wait(`!document.querySelector("dialog[open]") && ${says(idOf(twins[1]).slice(0, 4), TO)}`, "the composer writing to the twin");
    await type(composer, "For the second of the two.", "a draft for the twin");
    for (const short of [
      [720, 481],
      [480, 321],
      // The smallest window at 200 percent.
      [360, 241],
    ]) {
      await size(short);
      await sleep(200);
      await run(`document.querySelector(".team-compose").scrollIntoView({ block: "nearest" })`);
      await sleep(100);
      await named(`large-group-${theme}-${short.join("x")}`, idOf(twins[1]));
      await shot(`large-twin-${theme}-${short.join("x")}`);
    }
    await type(composer, "", "the draft, cleared");
    await size([390, 800]);
    await sleep(200);
    await fits(`large-group-${theme}-narrow`);
    await named(`large-group-${theme}-narrow`, idOf(twins[1]));
    await shot(`large-group-${theme}-390x800`);
    await click(labelled("Show workstreams and agents", ".team"), "the column, in a narrow window");
    await wait(`document.querySelector(".team[data-rail=open]")`, "the column opened over the conversation");
    check(await run(`Boolean(${SEARCH})`), "In a narrow window the column has no search");
    await search("stream 17 codex part 2");
    await wait(`document.querySelectorAll(".team-rail .team-rail-sessions .ui-list-row-main .team-name").length === 2`, "the search in a narrow window");
    await fits(`large-nav-${theme}-narrow`);
    await shot(`large-nav-${theme}-390x800`);
    await size(wide);
    await sleep(200);
    await named(`large-group-${theme}, wide`, idOf(twins[1]));
  }
};
