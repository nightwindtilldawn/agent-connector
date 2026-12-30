// Held primary-button gestures on the same private desktop as native.cjs.
// Send client coordinates relative to the current HWND, even after it moved
// or changed shape. Only the main process's screen cursor is simulated.
const assert = require("node:assert/strict");
const { setTimeout: sleep } = require("node:timers/promises");

module.exports = async function heldDrag({ strip, area, settings, run, hit, drags, opened, setCursor, restore, capture, until, log }) {
  const report = {};
  const bounds = () => strip.getBounds();
  const matches = (style, vertical) => run(style === "hud"
    ? `document.querySelector(".agent-dock")?.dataset.vertical === "${vertical}"`
    : `document.querySelector(".notify-traditional") !== null && Boolean(document.querySelector(".notify-traditional[data-horizontal=true]")) === ${!vertical}`);
  const point = async (style) => {
    const selector = style === "hud" ? ".hud-agent[data-provider=codex]" : ".notify-row";
    const [x, y] = await run(`(() => {
      const r = document.querySelector("${selector}").getBoundingClientRect();
      return [Math.floor(r.x + r.width/2),Math.floor(r.y + r.height/2)];
    })()`);
    const b = bounds();
    return { x: b.x + x, y: b.y + y };
  };
  const send = async (p, kind) => {
    setCursor(p);
    const b = bounds();
    await hit([[p.x - b.x, p.y - b.y]], b.width, kind);
  };
  const middle = { x: area.x + Math.floor(area.width / 2), y: area.y + Math.floor(area.height / 2) };
  const edges = {
    left: { ...middle, x: area.x + 16 },
    top: { ...middle, y: area.y + 16 },
    right: { ...middle, x: area.x + area.width - 16 },
    bottom: { ...middle, y: area.y + area.height - 16 },
    floating: middle,
  };
  const activate = async (style) => {
    await settings({ style, reset: 1, orientation: "auto" }, style === "hud" ? "dark" : "light");
    await until(() => run(style === "hud" ? '!!document.querySelector(".hud-agent")' : '!!document.querySelector(".notify-traditional .notify-row")'), style);
    await sleep(150);
  };
  for (const style of ["traditional", "hud"]) {
    const hud = style === "hud";
    await activate(style);
    const before = opened.length;
    const noClick = async () => {
      assert.equal(opened.length, before, style + " drag opened a session");
      assert.equal(await run('!!document.querySelector(".hud-detail")'), false, "Drag opened agent details");
    };
    const press = async () => {
      const start = drags.length;
      const p = await point(style);
      await send(p, "down");
      await until(() => drags[start] === "start", style + " drag from action");
      return { start, p };
    };
    const release = async (start, p) => {
      await send(p, "up");
      await until(() => drags.includes("end", start), style + " release");
      await sleep(120);
    };

    if (hud) {
      // Open a card first. On a short display it cannot fit either above or
      // below a centred rail. Crossing the midpoint must not displace it.
      const click = await press();
      await release(click.start, click.p);
      await until(() => run('!!document.querySelector(".hud-detail")'), "open detail before dragging");
      const held = await press();
      let previous;
      for (const dy of [-1, 0]) {
        const p = { x: middle.x + 100, y: middle.y + dy };
        await send(p, "move");
        await until(() => run('!document.querySelector(".hud-detail")'), "fold detail on drag");
        await sleep(150);
        const over = await point(style);
        assert.ok(Math.abs(over.x - p.x) <= 2 && Math.abs(over.y - p.y) <= 2, "open card displaced pressed action");
        if (previous) assert.ok(Math.abs(previous.y - bounds().y) <= 2, "jump at screen midpoint");
        previous = bounds();
      }
      await release(held.start, await point(style));
      await noClick();
      assert.deepEqual(bounds(), previous, "open detail drag jumped after release");
      log("Open detail folded and pressed agent stayed under pointer through midpoint and release.");
    }

    // Release on the very button that started the drag. A release outside
    // it could hide a missing click guard.
    const simple = await press();
    const shifted = { x: simple.p.x - 60, y: simple.p.y + 60 };
    await send(shifted, "move");
    await until(() => drags.includes("move", simple.start), style + " action moved");
    const over = await point(style);
    assert.ok(Math.abs(over.x - shifted.x) <= 2 && Math.abs(over.y - shifted.y) <= 2, style + " action left pointer");
    await release(simple.start, over);
    await noClick();

    // Rotate repeatedly without releasing. Inspect the actual renderer and
    // native window both before and after another move at the same position.
    const { start } = await press();
    const positions = {};
    let vertical = !hud;
    for (const edge of hud ? ["left", "top", "right", "bottom", "left", "floating"] : ["top", "right", "bottom", "left", "top", "floating"]) {
      const p = edges[edge];
      if (edge !== "floating") vertical = edge === "left" || edge === "right";
      const step = drags.length;
      await send(p, "move");
      await until(() => drags.includes("move", step), style + " move to " + edge);
      await until(() => matches(style, vertical), style + " orientation at " + edge);
      await sleep(140);
      const here = bounds();
      log(JSON.stringify({ style, edge, vertical, pointer: p, held: here }));
      const { x, y, width, height } = here;
      assert.ok(p.x >= x && p.x < x + width && p.y >= y && p.y < y + height, style + " lost pointer at " + edge);
      const gap = { left: x - area.x, top: y - area.y, right: area.x + area.width - x - width, bottom: area.y + area.height - y - height };
      if (edge !== "floating") assert.ok(gap[edge] >= 0 && gap[edge] <= 24, "Not docked at " + edge);
      if (hud) assert.equal(height > width, vertical);
      // A class change alone isn't a rotation. The first two actions
      // must already be laid out along the new axis before mouse-up.
      if (hud || vertical || width >= 480) {
        const [a, b] = await run(`Array.from(document.querySelectorAll("${hud ? ".hud-agent" : ".notify-row"}"), el => {
          const {x,y,width,height} = el.getBoundingClientRect();
          return {x,y,width,height};
        }).slice(0,2)`);
        if (vertical) assert.ok(Math.abs(a.x - b.x) <= 1 && b.y >= a.y + a.height - 1, style + " still horizontal");
        else assert.ok(Math.abs(a.y - b.y) <= 1 && b.x >= a.x + a.width - 1, style + " still vertical");
      }
      await send(p, "move");
      await sleep(100);
      assert.equal(await matches(style, vertical), true, style + " flipped twice at " + edge);
      assert.deepEqual(bounds(), here, style + " jumped under stationary pointer at " + edge);
      assert.ok(!drags.slice(start).some((phase) => phase === "end" || phase === "cancel"), "Lost capture while moving");
      if (capture && !positions[edge]) await capture("held-" + style + "-" + edge);
      positions[edge] = here;
    }
    await release(start, middle);
    await noClick();
    assert.deepEqual(bounds(), positions.floating, style + " jumped on release");
    restore();
    await sleep(160);
    assert.equal(await matches(style, vertical), true, style + " forgot floating orientation");
    assert.deepEqual(bounds(), positions.floating, style + " forgot floating position");

    // A subsequent click with a tiny shake must still activate exactly its
    // original control. This also catches a stale guard swallowing the click.
    const tiny = await press();
    const jitter = { x: tiny.p.x + 2, y: tiny.p.y + 1 };
    await send(jitter, "move");
    await release(tiny.start, jitter);
    assert.ok(!drags.includes("move", tiny.start), "Small movement became a drag");
    if (hud) {
      await until(() => run('document.querySelector(".hud-agent[data-provider=codex]")?.getAttribute("aria-expanded")==="true"'), "agent click");
      assert.equal(opened.length, before);
    } else {
      await until(() => opened.length > before, "session click");
      assert.deepEqual(opened.slice(before), ["codex:sample-0"]);
      assert.deepEqual(bounds(), positions.floating);
    }
    report[style] = { positions, restored: true, jitterClick: true };
  }
  await activate("traditional");
  assert.equal(await matches("traditional", false), true, "Style switch lost horizontal strip");
  assert.deepEqual(bounds(), report.traditional.positions.floating, "Style switch lost strip placement");
  return report;
};
