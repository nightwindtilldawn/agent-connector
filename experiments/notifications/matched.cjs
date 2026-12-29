// Run node experiments/notifications/matched.cjs from the project root after
// build.mjs. An optional argument names the local Electron executable.
// Only the preview's in-memory data changes. The desktop renderer owns all
// labels, priorities, ordering and styles.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const out = path.resolve("dist/evidence/matched");
fs.mkdirSync(out, { recursive: true });
// Close the profile after Electron (including its GPU subprocess) exits.
if (!process.versions.electron) {
  const profile = fs.mkdtempSync(path.join(out, "profile-"));
  try {
    const binary = process.argv[2] ? path.resolve(process.argv[2]) : require("electron");
    const result = require("node:child_process").spawnSync(binary, ["--user-data-dir=" + profile, __filename], {
      windowsHide: true, stdio: "inherit", timeout: 60000,
    });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  } finally {
    if (path.dirname(profile) === out && path.basename(profile).startsWith("profile-")) {
      fs.rmSync(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
    }
  }
  return;
}
const { app, BrowserWindow } = require("electron");
const selected = app.commandLine.getSwitchValue("user-data-dir");
if (path.dirname(selected) !== out || !path.basename(selected).startsWith("profile-")) {
  app.setPath("userData", fs.mkdtempSync(path.join(out, "profile-")));
}
app.commandLine.appendSwitch("force-device-scale-factor", "1");
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function scenario(sample) {
  const now = Date.now();
  const data = sample(6, now);
  const examples = [
    ["claude", "Polish the workstream sidebar", "Workbench & UI", 6],
    ["codex", "Review the snapshot fix", "Team engine", 2],
    ["grok", "Plan the usage report", "Usage & billing", 1],
    ["deepseek", "Check formatting", "Workbench & UI", 4],
    ["antigravity", "Inspect the build", "Team engine", 5],
    ["muse-acp", "Read the results", "Usage & billing", 3],
  ];
  for (const [i, [agent, title, folder, minutes]] of examples.entries()) {
    const session = data.sessions[i];
    const updatedAt = now - minutes * 60000 - 5000;
    Object.assign(session, {
      agent, title, updatedAt, key: agent + ":" + session.sessionId, cwd: "C:\\Demo\\" + folder,
      state: i < 3 ? "waiting" : i === 5 ? "idle" : "running",
    });
    Object.assign(data.requests[i], { agent, createdAt: updatedAt });
  }
  data.requests.length = 3;
  data.quotas = [65, 24, 97, 43, 86, 91].map((remaining, i) => ({
    ...data.quotas[0],
    agent: data.sessions[i].agent,
    windows: [{ ...data.quotas[0].windows[0], usedPercent: 100 - remaining }],
  }));
  return data;
}

function measure() {
  const panel = document.querySelector(".notification-panel");
  const box = panel.getBoundingClientRect();
  const round = (n) => Number(n.toFixed(2));
  const info = (el) => {
    const r = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    const result = {
      x: round(r.x - box.x), y: round(r.y - box.y), width: round(r.width), height: round(r.height),
      font: style.fontSize, weight: style.fontWeight, radius: style.borderRadius,
      color: style.color, background: style.backgroundColor,
    };
    if (el.classList.contains("ui-ring-track")) {
      const scale = el.getScreenCTM();
      result.stroke = round(Number.parseFloat(style.strokeWidth) * Math.hypot(scale.a, scale.b));
      result.diameter = round(r.width + result.stroke);
    }
    return result;
  };
  const elements = {};
  for (const selector of [
    ".notify-head", ".notify-head strong", ".notify-badge", ".notify-grip", ".notify-row", ".notify-title",
    ".notify-sub", ".notify-age", ".notify-peers", ".notify-peers button", ".notify-remaining",
    ".hud-bar", ".hud-agent", ".ui-ring-track", ".hud-agent .ui-badge", ".hud-bell", ".hud-detail", ".hud-detail h2",
  ]) {
    const matches = Array.from(panel.querySelectorAll(selector), info);
    if (matches.length) elements[selector] = matches;
  }
  const bounds = { x: Math.round(box.x), y: Math.round(box.y), width: Math.ceil(box.width), height: Math.ceil(box.height) };
  // The noninteractive motion surface is a sibling of the real controls.
  const flight = document.querySelector(".hud-flights")?.getBoundingClientRect();
  if (flight) {
    const x = Math.min(bounds.x, Math.floor(flight.left));
    const y = Math.min(bounds.y, Math.floor(flight.top));
    bounds.width = Math.max(bounds.x + bounds.width, Math.ceil(flight.right)) - x;
    bounds.height = Math.max(bounds.y + bounds.height, Math.ceil(flight.bottom)) - y;
    bounds.x = x;
    bounds.y = y;
  }
  return {
    bounds,
    layout: { panel: info(panel), elements, text: panel.innerText, agents: Array.from(panel.querySelectorAll(".hud-agent"), (e) => e.ariaLabel) },
  };
}

// Compare rendered geometry with the public sample at normal size. Do not
// use the surrounding wallpaper, simulated text or raw pixel equality as a proxy.
function verifyGeometry(metrics) {
  for (const theme of ["light", "dark"]) {
    const strip=metrics["traditional-"+theme], rail=metrics["hud-"+theme], vertical=metrics["vertical-"+theme], inbox=metrics["bell-"+theme];
    function near(label,value,target,delta=1) {
      assert.ok(Number.isFinite(value) && Math.abs(value-target)<=delta, theme+" "+label+" expected "+target+" got "+value);
    }
    const size=(name,rect,w,h)=>{
      near(name+" width",rect.width,w);
      near(name+" height",rect.height,h);
    };
    size("strip",strip.panel,356,311);
    near("strip radius",parseFloat(strip.panel.radius),15);
    near("header height",strip.elements[".notify-head"][0].height,46);
    near("header left",strip.elements[".notify-head strong"][0].x,45);
    near("header font",parseFloat(strip.elements[".notify-head strong"][0].font),15);
    for(const r of strip.elements[".notify-title"])near("session left",r.x,45);
    for(const r of strip.elements[".notify-sub"])near("context font",parseFloat(r.font),13);
    for(const row of strip.elements[".notify-row"])near("row height",row.height,60.44);
    const [working,finished]=strip.elements[".notify-peers button"];
    size("peer",working,finished.width,finished.height);
    near("summaries",strip.elements[".notify-peers"][0].height,43);
    near("remaining",strip.elements[".notify-remaining"][0].height,40);
    size("horizontal",rail.panel,405,66);
    size("vertical",vertical.panel,66,405);
    for (const state of [rail,vertical]){
      near("bar radius",parseFloat(state.elements[".hud-bar"][0].radius),25);
      const rings=state.elements[".ui-ring-track"];
      assert.equal(rings.length,6);
      assert.equal(state.elements[".hud-agent .ui-badge"].length,3);
      for (const [i,r] of rings.entries()){
        near("ring diameter",r.diameter,48);
        near("ring center",state===rail?r.x+r.width/2:r.y+r.height/2,62+i*53);
      }
    }
    const card=inbox.elements[".hud-detail"][0];
    size("card",card,314,241);
    near("card gap",card.y-inbox.elements[".hud-bar"][0].height,12);
    near("card center",card.x+card.width/2,380,4);
  }
}

async function main() {
  const { sample } = await import("../notification-native/fixture.mjs");
  const win = new BrowserWindow({
    width: 1150, height: 900, show: false, useContentSize: true,
    webPreferences: { offscreen: true, backgroundThrottling: false, contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  const w = win.webContents;
  const js = (code) => w.executeJavaScript(code);
  async function until(condition) {
    for (let i = 0; i < 80; ++i) {
      if (await js("Boolean(" + condition + ")")) return;
      await wait(50);
    }
    throw Error("Preview did not reach " + condition);
  }
  const metrics = {};
  async function capture(name) {
    w.invalidate();
    await wait(180);
    const { bounds, layout } = await js("(" + measure + ")()");
    const image = await w.capturePage(bounds);
    assert.deepEqual(image.getSize(), { width: bounds.width, height: bounds.height });
    fs.writeFileSync(path.join(out, name + ".png"), image.toPNG());
    metrics[name] = layout;
  }
  for (const theme of ["light", "dark"]) {
    await win.loadFile(path.resolve("dist/evidence/notifications/demo.html"));
    await until("rehearse.connections === 1 && window.stripFirst");
    const full = scenario(sample);
    const traditional = { ...full, quotas: full.quotas.slice(0, 3) };
    const pending = Object.fromEntries(Object.entries(full).map(([key, rows]) => [key, rows.filter((r) => r.agent !== "codex")]));
    const set = (data) => js("Object.assign(rehearse.data," + JSON.stringify(data) + "); rehearse.change()");
    await js(`rehearse.theme('${theme}');
      localStorage.setItem("agent-connector.finished", JSON.stringify({"muse-acp:sample-5":Date.now()}));
      window.dispatchEvent(new StorageEvent("storage",{key:"agent-connector.finished"}));`);
    await set(traditional);
    await until("window.stripFirst==='claude:sample-0' && rehearse.layout.count===3 && rehearse.layout.working===2 && rehearse.layout.finished===1");
    await capture("traditional-" + theme);
    await set(full);
    await js("rehearse.prefs({style:'hud',orientation:'horizontal'})");
    await until("document.querySelectorAll('.hud-agent').length===6");
    await until("document.querySelectorAll('.hud-agent[aria-label*=\"%\"]').length===6");
    await capture("ordered-" + theme);
    // Match the demo's sequence without overriding the application's fixed
    // provider order. A late arrival appends while another target is hovered.
    await set(pending);
    await until("document.querySelectorAll('.hud-agent').length===5");
    await js("document.querySelector('.hud-agent').dispatchEvent(new PointerEvent('pointerover',{bubbles:true}))");
    await until("rehearse.layout.stable");
    await set(full);
    await until("rehearse.layout.count===3 && document.querySelectorAll('.hud-agent').length===6");
    await capture("hud-" + theme);
    assert.deepEqual(metrics["hud-" + theme].agents.map((label) => label.match(/(\d+)%/)[1]), ["65", "97", "43", "86", "91", "24"]);
    await js("document.querySelector('.hud-bell').click()");
    await until("document.querySelectorAll('.hud-detail .notify-row').length===3");
    await capture("bell-" + theme);
    await js("document.querySelector('.hud-bell').click(); rehearse.prefs({orientation:'vertical'})");
    await until("document.querySelector('.hud-bar').offsetHeight > document.querySelector('.hud-bar').offsetWidth");
    await capture("vertical-" + theme);
    // Both short cards fit beside the same 405px rail. The native shape
    // still needs fresh height, even though the outer box doesn't resize.
    for (const selector of [".hud-bell",".hud-agent",".hud-bell"]){
      await js("document.querySelector('"+selector+"').click()");
      await until("rehearse.layout.surfaces?.length===2 && Math.abs(rehearse.layout.surfaces[1].height-document.querySelector('.hud-detail').getBoundingClientRect().height)<1");
      assert.equal(await js("rehearse.layout.height"),405);
    }
    await js("document.querySelector('.hud-bell').click()");
    await until("!rehearse.layout.surfaces");
    await js("rehearse.prefs({orientation:'horizontal'})");
    await until("document.querySelector('.hud-bar').offsetHeight < document.querySelector('.hud-bar').offsetWidth");
    // The public demo uses short session names for the flight example.
    await js("rehearse.data.sessions[0].title='UI polish';rehearse.data.sessions[1].title='Review';rehearse.change()");
    await wait(300);
    await js("rehearse.send('observed','sample-flight',1,0)");
    await until("document.querySelector('.hud-flights')");
    await wait(545); // Plus 180 ms to paint in capture(), halfway through a 1.45 s flight.
    await capture("flight-" + theme);
    await until("document.querySelector('.hud-flights').parentElement.innerText.includes('Review → UI polish') || document.querySelector('.hud-flights').parentElement.textContent.includes('Review→UI polish')");
    await js("rehearse.prefs({privacy:true})");
    await until("!document.querySelector('.hud-flights')?.parentElement.textContent.match(/Review|UI polish/)");
    await js("rehearse.prefs({reducedMotion:true})");
    await until("!document.querySelector('.hud-flights')");
    assert.equal(await js("rehearse.connections"), 1);
    assert.equal(await js("rehearse.layout.count"), 3);
  }
  verifyGeometry(metrics);
  fs.writeFileSync(path.join(out,"metrics.json"), JSON.stringify(metrics, null, 2) + "\n");
  fs.rmSync(path.join(out, "error.log"), { force: true });
  win.destroy();
}

app.whenReady().then(main).then(() => app.quit()).catch((error) => {
  fs.writeFileSync(path.join(out, "error.log"), String(error.stack));
  app.exit(1);
});
