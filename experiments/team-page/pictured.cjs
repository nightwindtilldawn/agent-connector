// The picture step the rooms adoption.cjs, rounds.cjs and overnight.cjs share: one state of the page as it stands,
// in both themes, in the app's usual window, a narrow one, and the usual one at 150% and 200%. It is autonomy.cjs's
// own step, made for more than one room. The theme is painted, not loaded: a load would lose what the owner opened
// or entered.
//
//   const pictured = require("./pictured.cjs")(tools, { room: "adoption", heard: () => ["lead", "auth"] });
//   await pictured("form-off", code, { block: "center" });
//
// A picture's name is <room>-<state>-<theme>-<width>x<height>.png, by what the window leaves in CSS pixels: 960x600
// is the usual window at 150%, and 720x450 at 200%. `narrow` and `zooms`: another narrow window, or fewer zooms.
module.exports = ({ ask, run, at, click, sleep, check, shot, fits, fitsDialog, seeInDialog, THEMES }, { room, heard, narrow = 390, zooms = [1.5, 2] }) => {
  const WIDE = [1440, 900, 1];
  const NARROW = [narrow, 800, 1];
  const ZOOMED = zooms.map((factor) => [1440, 900, factor]);
  /** Where the window is narrow the overview is a panel over the conversation, opened by this. */
  const opener = `document.querySelector('.team:not([data-side=open]) [aria-label^="Show the overview"]')`;
  /** The overview as a panel over the conversation, where it is one and is open. */
  const overlaid = `Boolean(document.querySelector(".team[data-side=open]"))`;
  /**
   * `see`: the part the picture is of, brought to where `block` says in what scrolls. `side`: it is in the overview,
   * which is opened where the window made it a panel. Otherwise it is in the room's middle, and such a panel is put
   * away. `dialog`: the picture is of the open dialog. `zoomed`: at 150% and 200% too.
   */
  return async (label, see, { zoomed = true, block = "start", dialog = false, side = true } = {}) => {
    // The sessions that are open stay so, however long the walk has taken by now.
    await ask({ step: "sessions-heard", of: heard() });
    await sleep(250);
    for (const theme of THEMES) {
      await run(`document.documentElement.dataset.theme = ${JSON.stringify(theme)}; void 0`);
      for (const window of [WIDE, NARROW, ...(zoomed ? ZOOMED : [])]) {
        await at(window);
        await sleep(220);
        const drawn = dialog ? `document.querySelector("dialog[open]")?.getBoundingClientRect().width > 0` : `${see}?.getBoundingClientRect().width > 0`;
        // The page puts the overview's panel away a moment after its window changes, later on a busy machine: so the
        // part is looked for again once it is in place, and the panel opened again where it went.
        for (let again = 0; again < 4; again++) {
          if (!side && !dialog && (await run(overlaid))) {
            await run(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); void 0`);
            await sleep(200);
          }
          for (let tries = 0; side && tries < 20 && !(await run(drawn)); tries++) {
            if (await run(`Boolean(${opener})`)) await click(opener);
            await sleep(120);
          }
          await sleep(200);
          if (dialog) await seeInDialog(see);
          else await run(`${see}?.scrollIntoView({ block: ${JSON.stringify(block)} }); void 0`);
          await sleep(150);
          if ((await run(drawn)) && (side || dialog || !(await run(overlaid)))) break;
        }
        const file = `${room}-${label}-${theme}-${Math.round(window[0] / window[2])}x${Math.round(window[1] / window[2])}`;
        // A part that is shut isn't drawn, and keeps the box it had when it last was until it is measured: once here,
        // so that the check of what is wider than the window reads nothing from an earlier window.
        await run(`for (const el of document.querySelectorAll(".team details:not([open]) > :not(summary)")) el.getBoundingClientRect(); void 0`);
        await fits(file);
        if (dialog) await fitsDialog(file);
        // What the picture is of can be seen in it: a part that is cut off below the window shows nothing.
        check(await run(`(() => { const r = ${see}?.getBoundingClientRect(); return Boolean(r) && r.width > 0 && r.top >= -1 && r.top < innerHeight - 8; })()`), `${file}: what the picture is of isn't in it`);
        await shot(file);
      }
    }
    await run(`document.documentElement.dataset.theme = "light"; void 0`);
    await at(WIDE);
    await sleep(200);
  };
};
