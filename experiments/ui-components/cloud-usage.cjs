// UI_PREVIEW_USAGE=1 UI_PREVIEW_CLOUD=1 with capture.mjs --agents-only, --label before or after.
// Cursor's usage report: the desktop sessions counted from its log, with each state of its cloud runs.
// Synthetic counts, no log, no key and no provider.
module.exports = async ({ run, wait, shot, sleep, w, label }) => {
  const q = (s) => "document.querySelector(" + JSON.stringify(s) + ")";
  const before = label === "before";
  const base = { id: "cursor-cloud", readAt: Date.now() - 180000, agents: 14, measured: 31, waiting: 0, missing: 0 };
  const states = {
    off: { ...base, state: "off", readAt: undefined, agents: 0, measured: 0 },
    reading: { ...base, state: "reading" },
    ready: { ...base, state: "ready", waiting: 2 },
    missing: { ...base, state: "ready", measured: 12, missing: 19 },
    refused: { ...base, state: "refused" },
    failed: { ...base, state: "failed" },
  };
  for (const [theme, width, zoom] of [["light", 1280, 1], ["dark", 1280, 1], ["dark", 570, 1], ["light", 800, 2]]) {
    const id = [label, theme, width, zoom + "x"].join("-");
    w.setSize(width, 950);
    w.webContents.setZoomFactor(zoom);
    await run('localStorage.setItem("theme",' + JSON.stringify(theme) + ');location.replace("/");void 0');
    await sleep(600);
    await wait(q("[aria-label=Settings]"));
    await run(`window.cloudStates=${JSON.stringify(states)};window.opened=[];
      window.agentConnector={...window.agentConnector,openUsageKey:async(source)=>{opened.push(source);return !window.blocked}};
      const original=window.fetch.bind(window);
      window.fetch=async(url,opts)=>{
        const res=await original(url,opts);
        if(!String(url).includes("stats?view=agents"))return res;
        const body=await res.json(),cloud=cloudStates[window.cloudCase??"off"];
        const period=body.models[0]?.period??0;
        body.availability={"grok-acp":"partial"};
        if(${before})body.cursorReading={at:Date.now()-180000,model:"grok-4.7",input:318400,output:2210,cacheRead:301000,cacheWrite:0};
        else for(const [model,input,output,requests] of [["grok-4.7",41500000,210000,320],["claude-opus-5.6",812000,9400,21]])
          body.models.push({agent:"grok-acp",model,origin:"cursor-log",period,input,output,requests});
        if(cloud.measured)body.models.push({agent:"grok-acp",model:"Unknown",origin:"cursor-cloud",period,input:131600,output:11110,requests:null});
        return Response.json({...body,cloud:{"grok-acp":cloud}});
      };void 0`);
    await run(q("[aria-label=Settings]") + ".click();void 0");
    await wait(q("#settings-tab-usage"));
    await run(q("#settings-tab-usage") + ".click();void 0");
    const row = "document.querySelector('.agent-usage[data-usage-source=\"grok-acp\"]')";
    await wait(row);
    await run(row + ".click();void 0");
    const text = q(".usage-workspace") + "?.innerText";
    await wait(text + "?.includes('Token usage')");
    /** The open text on how usage is counted. */
    const counted = async () => {
      const box = "[...document.querySelectorAll('.usage-content details')].find(d=>d.innerText.includes('How usage is counted'))";
      await run(box + ".querySelector('summary').click();void 0");
      await wait(box + ".open");
      await run(box + ".scrollIntoView({block:'end'});void 0");
      await sleep(250);
      await shot(id + "-counted");
      await run(box + ".querySelector('summary').click();void 0");
    };
    /** The report from its top, then Cursor's summary in its settings. */
    const meters = async () => {
      await run(q(".usage-account") + ".scrollIntoView({block:'center'});void 0");
      await sleep(250);
      await shot(id + "-meters");
      await run("[...document.querySelectorAll('.usage-workspace button')].find(b=>b.textContent.includes('Integration settings')).click();void 0");
      const stats = q(".agent-pane:not([hidden]) .summary-stats");
      await wait(stats + "?.innerText.includes(' tokens')");
      await run(stats + ".scrollIntoView({block:'center'});void 0");
      await sleep(250);
      if (await run("[" + stats + ",document.documentElement].some(e=>e.scrollWidth>e.clientWidth+1)")) throw Error(id + " summary overflows");
      await shot(id + "-summary");
    };
    if (before) {
      await run(q(".usage-content") + ".scrollIntoView({block:'start'});void 0");
      await sleep(250);
      await shot(id);
      await counted();
      await meters();
      continue;
    }
    const proof = {
      off: "Not connected",
      reading: "Reading past runs · 31 runs so far",
      ready: "31 runs measured · 2 pending · Last read",
      missing: "Cursor gives no usable token count for 19 cloud runs. Totals leave them out.",
      refused: "The saved key was refused",
      failed: "Couldn’t be read · Last read",
    };
    for (const state of Object.keys(states)) {
      await run("window.cloudCase=" + JSON.stringify(state));
      await run(q('.usage-page [aria-label="Refresh usage"]') + ".click();void 0");
      await wait(text + "?.includes(" + JSON.stringify(proof[state]) + ")");
      if (state !== "off") await wait(text + ".includes('Cloud agent')");
      await run(q(".usage-content") + ".scrollIntoView({block:'start'});void 0");
      await sleep(250);
      const wide = await run("[...document.querySelectorAll('.usage-content,.usage-content .ui-row,.usage-page,.settings-panel')].filter(e=>e.clientWidth&&e.scrollWidth>e.clientWidth+1).length");
      if (wide) throw Error(id + " " + state + " overflows");
      await shot(id + "-" + state);
    }
    await counted();
    const button = q('[aria-label="Manage cloud agent usage"]');
    await run(button + ".click();void 0");
    await wait("window.opened.join()==='cursor-cloud'");
    await run("window.blocked=true;void 0");
    await wait("!" + button + ".disabled");
    await run(button + ".click();void 0");
    await wait(text + ".includes('Couldn’t open the private key window.')");
    await wait(text + ".includes('Grok models') && " + text + ".includes('Third-party models')");
    await meters();
    console.log("Cloud usage states passed", id);
  }
};
