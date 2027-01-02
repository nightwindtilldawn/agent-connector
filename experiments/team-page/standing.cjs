// How a run stands, and a Workbench whose tasks couldn't be read again (docs/team.md, "How a run stands"). Run with
// capture.mjs --only room --room standing. Everything in it is synthetic.
//
// The page's made-up data shows a run in each of its states: in both themes, in the usual window and one 480 wide, with
// the overview open, which is where the reason stands. Then the Workbench of a private engine: a read of its tasks that
// fails leaves them in place under a notice, and the page reads them again by itself once the engine answers.
const STANDS = {
  run: "Working",
  "waits-agent": "Waits for an agent",
  "waits-ci": "Waits for CI",
  "waits-memory": "Low on memory",
  limit: "Turn limit reached",
  recovering: "Recovering",
  paused: "Run paused",
  "subscription-only": "Waits for you",
  ended: "Run completed",
  stopped: "Run stopped",
};
const SIZES = [
  [1440, 900],
  [480, 800],
];

module.exports = async (tools) => {
  const { ask, open, load, room, run, wait, check, shot, size, fits, click, says, sleep, THEMES } = tools;

  await open({ web: "this" });
  await ask({ step: "team-on" });
  for (const [state, label] of Object.entries(STANDS))
    for (const theme of THEMES)
      for (const at of SIZES) {
        const name = `standing-${state}-${theme}-${at[0]}x${at[1]}`;
        await size(at);
        await room(`&team-sample=${state}`, theme);
        await sleep(200);
        check(await run(says(label, ".team")), `${name}: the page doesn't say "${label}"`);
        await fits(name);
        await shot(name);
        // Where the window is narrow the overview is a panel over the conversation.
        const opener = `document.querySelector('.team:not([data-side=open]) [aria-label^="Show the overview"]')`;
        if (at[0] > 480 || !(await run(`Boolean(${opener})`))) continue;
        await click(opener, "the overview");
        await sleep(300);
        await shot(`standing-${state}-overview-${theme}-${at[0]}x${at[1]}`);
      }

  // ---- the Workbench over a read of its tasks that fails ----
  const TASK = "Move the help pages";
  const NOTICE = `[...document.querySelectorAll(".ui-notice")].find((n) => n.textContent.includes("Tasks not updated"))`;
  const answers = (how) =>
    run(`(() => { window.__fetch ??= window.fetch; window.fetch = (input, init) => (!String(input).includes("/api/v1/working-state/board") || ${JSON.stringify(how)} === "engine" ? window.__fetch(input, init)
      : Promise.reject(new TypeError("Failed to fetch"))); })()`);
  for (const theme of THEMES)
    for (const at of SIZES) {
      const name = `workbench-stale-${theme}-${at[0]}x${at[1]}`;
      await size(at);
      await load("?view=workspace", theme);
      await wait(says(TASK, "body"), "the Workbench's tasks");
      check(!(await run(`Boolean(${NOTICE})`)), `${name}: a notice before anything failed`);
      await answers("fails");
      // Something changed, so the page reads its tasks again.
      const key = `new-${theme}-${at[0]}`;
      await ask({ step: "task-added", key, title: `Check the ${theme} theme at ${at[0]}` });
      await wait(`Boolean(${NOTICE})`, "the notice that the tasks aren't updated");
      check(await run(says(TASK, "body")), `${name}: the tasks are gone after one failed read`);
      check(!(await run(says("Workspace unavailable", "body"))), `${name}: the whole Workbench was replaced`);
      await sleep(200);
      await shot(name);
      // Nobody presses anything and nothing else changes: the page asks again, and the notice goes with the answer.
      await answers("engine");
      await wait(`!${NOTICE}`, "the notice gone once the engine answered");
      check(await run(says(`Check the ${theme} theme at ${at[0]}`, "body")), `${name}: the task added meanwhile isn't there after the read that succeeded`);
    }
};
