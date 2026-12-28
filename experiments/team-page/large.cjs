// A large project in the Team room (docs/adr/0012-project-coordinator-and-team-conversation.md, "Layout").
// Run with capture.mjs --only room --room large. Every request goes to the private, synthetic engine: forty
// workstreams and six hundred sessions beside the world's own four, two agents by turns, and every title shared by two
// sessions of one agent in its workstream. What is checked: the column is a list of workstreams until the owner opens
// one, a search finds a session by workstream, agent, name and id, two sessions of one name are told apart by their
// ids, and a message goes to the one session the composer names and to no other, also from an agent's group.
module.exports = async ({ ask, open, room, run, wait, check, shot, size, zoom, fits, click, type, button, labelled, says, composer, sleep, THEMES }) => {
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
    // Wide, then enlarged, then narrow with the column opened over the conversation.
    for (const factor of [1, 1.5, 2]) {
      await zoom(factor);
      await sleep(200);
      await fits(`large-group-${theme}-${factor * 100}`);
      await shot(`large-group-${theme}-1440x900${factor === 1 ? "" : `-${factor * 100}`}`);
    }
    await zoom(1);
    await size([390, 800]);
    await sleep(200);
    await fits(`large-group-${theme}-narrow`);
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
  }
};
