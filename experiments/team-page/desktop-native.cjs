// The desktop rehearsal's hands (desktop.cjs): one helper process that asks Windows what is at a point of the window
// and injects mouse and keyboard input as a person's (desktop-input.ps1), and the arithmetic between a point of the
// page and a point of the screen. Nothing here presses outside the rehearsal's own window: the helper refuses a point
// another window covers, and keys while another window is in front.
const { spawn } = require("node:child_process");
const { createInterface } = require("node:readline");
const { join } = require("node:path");

/** Windows' answers to "what is here" that the rehearsal names. */
const HIT = { 1: "the page", 2: "the title bar, which moves the window", 8: "Windows' minimize", 9: "Windows' maximize", 20: "Windows' close" };

module.exports = async ({ w, screen, run, sleep }) => {
  const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-File", join(__dirname, "desktop-input.ps1")], { stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
  const waiting = [];
  createInterface({ input: child.stdout }).on("line", (line) => {
    const next = waiting.shift();
    if (!next) return;
    try {
      next.done(JSON.parse(line));
    } catch {
      next.fail(Error(`The input helper said: ${line}`));
    }
  });
  child.on("exit", () => {
    for (const each of waiting.splice(0)) each.fail(Error("The input helper ended."));
  });
  await new Promise((done, fail) => waiting.push({ done, fail }));
  const hwnd = String(w.getNativeWindowHandle().readBigUInt64LE(0));
  const native = (request) =>
    new Promise((done, fail) => {
      waiting.push({ done, fail });
      child.stdin.write(`${JSON.stringify({ hwnd, ...request })}\n`);
    });

  /** A point of the page, in its own pixels, as a point of the screen in the screen's. */
  const toScreen = ([x, y]) => {
    const content = w.getContentBounds();
    const zoom = w.webContents.getZoomFactor();
    const at = screen.dipToScreenPoint({ x: Math.round(content.x + x * zoom), y: Math.round(content.y + y * zoom) });
    return [at.x, at.y];
  };
  /** The middle of something on the page, brought into view first as a person scrolls to it. */
  const centre = (code) =>
    run(`(() => { const el = ${code}; if (!el) return null; el.scrollIntoView({ block: "nearest", inline: "nearest" }); const r = el.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()`);
  /** The page keeps what was pressed on it, and whether a person's input made the press. Put back after each load. */
  const listen = () =>
    run(`(() => { if (window.__presses) return; window.__presses = []; addEventListener("click", (e) => window.__presses.push([e.isTrusted, e.clientX, e.clientY]), true); })()`);

  return {
    HIT,
    native,
    toScreen,
    centre,
    listen,
    /** What Windows says is at each point of the page: [what, whether this window is what is there]. */
    async probe(points) {
      if (!points.length) return [];
      const answer = await native({ do: "probe", points: points.map(toScreen) });
      if (!answer.ok) throw Error(`Windows' hit-test failed: ${answer.why}`);
      return answer.hits;
    },
    /**
     * A press of the real pointer on something, and whether the page got it there. Null when it did; else why not, in
     * words: another window was over it, or the press never reached the page (and what Windows says is at the point).
     */
    async press(code, { times = 1, point = null } = {}) {
      // `point`: where on it, for something whose middle is under something else (a scrim under its drawer).
      const at = point ?? (await centre(code));
      if (!at) return "it isn't on the page";
      await sleep(120);
      // What a person would press there is the thing that was meant, or something inside it.
      const there = await run(`(() => { const el = ${code}; const top = document.elementFromPoint(${at[0]}, ${at[1]}); return Boolean(el && top && (el === top || el.contains(top))); })()`);
      if (!there) return "something else on the page is over it";
      await listen();
      const before = await run("window.__presses.length");
      const answer = await native({ do: "click", at: toScreen(at), times });
      if (!answer.ok) return answer.why;
      await sleep(260);
      // The page may have been drawn again by what the press did: then it took the press.
      const since = await run(`window.__presses ? window.__presses.slice(${before}) : null`).catch(() => null);
      if (since === null) return null;
      const got = since.find(([trusted, x, y]) => trusted && Math.abs(x - at[0]) <= 3 && Math.abs(y - at[1]) <= 3);
      if (got) return null;
      const [[hit]] = await this.probe([at]);
      return `the press didn't reach the page there. Windows says that point is ${HIT[hit] ?? `something else (${hit})`}`;
    },
    /** Keys as the keyboard sends them, to whatever has the focus in this window. Null, or why nothing was sent. */
    async keys(text) {
      const answer = await native({ do: "text", text });
      await sleep(120 + text.length * 14);
      return answer.ok ? null : answer.why;
    },
    async key(vk, shift = false, ctrl = false) {
      const answer = await native({ do: "key", vk, shift, ctrl });
      await sleep(220);
      return answer.ok ? null : answer.why;
    },
    /** The pointer held down on one point of the page and let go on another. */
    async drag(from, to) {
      const answer = await native({ do: "drag", at: toScreen(from), to: toScreen(to) });
      await sleep(300);
      return answer.ok ? null : answer.why;
    },
    /** The window as the screen shows it. */
    async picture(file) {
      const answer = await native({ do: "shot", file });
      if (!answer.ok) throw Error(`The screen couldn't be read: ${answer.why}`);
    },
    end() {
      child.stdin.end();
    },
  };
};
