// The preview window for capture.mjs: opens Settings on every page in light and dark, wide and narrow, and saves
// what it shows, and checks that nothing is wider than its panel. With UI_PREVIEW_CHECKS it also checks the page
// refreshes (Agents, Usage & Billing): their place in the header, a draft kept through a refresh and through a
// failed one, keyboard focus with the tooltip, and Escape.
const { app, BrowserWindow, session } = require("electron");
const { writeFileSync } = require("node:fs");
const { join } = require("node:path");

const OUT = process.env.UI_PREVIEW_OUT;
const LABEL = process.env.UI_PREVIEW_LABEL;
const PAGES = process.env.UI_PREVIEW_COMPAT ? ["capabilities"] : ["general", "usage", "agents", "billing", "capabilities", "messaging", "knowledge"];
const SIZES = { wide: [1100, 860], narrow: [600, 860] };

app.setPath("userData", process.env.UI_PREVIEW_PROFILE);
app.disableHardwareAcceleration();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

app
  .whenReady()
  .then(async () => {
    // Signed in as the desktop app is: its requests to this engine carry the run's bearer (app/main.mjs).
    // `failing`: requests to this path fail, as an engine that can't answer would, to check a failed refresh.
    let failing = "";
    const ours = (url) => url.startsWith(process.env.UI_PREVIEW_ORIGIN + "/");
    session.defaultSession.webRequest.onBeforeSendHeaders((details, callback) => {
      if (ours(details.url)) details.requestHeaders.Authorization = `Bearer ${process.env.UI_PREVIEW_BEARER}`;
      callback({ requestHeaders: details.requestHeaders });
    });
    // `overlap` (from 1): every read of the launched sessions fails, and the first is held while the engine
    // announces a change, so a background read starts, and fails, while the page's own read is still out
    // (found by Codex's re-review of bcafaa4).
    let overlap = 0;
    let pendingHooks;
    const holdHooks=()=>{pendingHooks=[]};
    const releaseHooks=()=>{
      const pending=pendingHooks;
      pendingHooks=undefined;
      for(const callback of pending)callback({cancel:false});
    };
    const visit = async (page) => {
      await run(`document.querySelector('#settings-tab-${page === "billing" ? "usage" : page}').click();void 0`);
      if (page === "billing") {
        const jump = "document.querySelector('[data-return=usage-billing]')";
        await wait(jump);
        await run(jump+".click();void 0");
      }
    };
    session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
      if (pendingHooks && ours(details.url) && new URL(details.url).pathname==="/api/hooks") {
        pendingHooks.push(callback);
        return;
      }
      if (overlap && ours(details.url) && new URL(details.url).pathname === "/api/v1/workbench/launchers") {
        if (overlap++ === 1) {
          process.send?.("change");
          setTimeout(() => callback({ cancel: true }), 1600);
        } else callback({ cancel: true });
        return;
      }
      callback({ cancel: !!failing && ours(details.url) && new URL(details.url).pathname === failing });
    });
    // Use a real hidden HWND for the Windows caption hit test. Offscreen windows omit native chrome.
    const chrome = process.platform === "win32" && process.env.UI_PREVIEW_PREFERENCES;
    const w = new BrowserWindow({
      show: false, width: 1100, height: 860, autoHideMenuBar: true,
      ...(chrome ? (await import("../../app/titlebar.mjs")).titleBarOptions("light") : {}),
      webPreferences: { offscreen: !chrome, backgroundThrottling: false },
    });
    if (!chrome) w.webContents.setFrameRate(30);
    const run = (code) =>
      w.webContents.executeJavaScript(code).catch((e) => {
        throw Error(`${e.message}\n  in: ${code.slice(0, 160)}`);
      });
    const wait = async (code, what = code) => {
      for (let i = 0; i < 100; i++) {
        if (await run(`Boolean(${code})`)) return;
        await sleep(80);
      }
      const panel = await run("document.querySelector('#settings-panel')?.innerText.slice(0, 400) ?? ''");
      throw Error(`Timed out: ${what}. The panel shows: ${panel}`);
    };
    // Paths under the user's profile or the preview's temporary folder never reach a picture.
    const mask = () =>
      run(`(() => {
        const swap = (s) => s.split(${JSON.stringify(process.env.UI_PREVIEW_TEMP)}).join("%TEMP%\\\\ac-ui-preview").split(${JSON.stringify(process.env.UI_PREVIEW_HOME)}).join("%USERPROFILE%");
        const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        for (let n = walk.nextNode(); n; n = walk.nextNode()) if (n.nodeValue.includes(":\\\\")) n.nodeValue = swap(n.nodeValue);
        for (const el of document.querySelectorAll("input, select option, [title]")) {
          if (el.value?.includes?.(":\\\\")) el.value = swap(el.value);
          if (el.title?.includes(":\\\\")) el.title = swap(el.title);
        }
      })()`);
    const shot = async (name) => {
      await mask();
      if (chrome) {
        // A hidden native window can return the last frame before Settings opened.
        await w.webContents.capturePage(undefined, { stayHidden: true });
        w.webContents.invalidate();
      }
      await sleep(250);
      const image = await w.webContents.capturePage();
      writeFileSync(join(OUT, `${name}.png`), image.toPNG());
      if (chrome) writeFileSync(join(OUT, `${name}.small.png`), image.resize({width:Math.min(780,image.getSize().width)}).toPNG());
    };

    await w.loadURL(process.env.UI_PREVIEW_URL);
    await wait("document.querySelector('[aria-label=Settings]')", "the workbench");
    if (process.env.UI_PREVIEW_NOTIFICATIONS) {
      await require("../notifications/settings.cjs")({run,wait,shot,sleep,w,label:LABEL});
      return app.exit(0);
    }
    if (process.env.UI_PREVIEW_ACCESS) {
      await require("./access.cjs")({run,wait,shot,sleep,w,label:LABEL});
      return app.exit(0);
    }
    if (process.env.UI_PREVIEW_POLISH) {
      await require("./polish.cjs")({run,wait,shot,sleep,w,label:LABEL});
      return app.exit(0);
    }
    if (process.env.UI_PREVIEW_SEARCH) {
      await require("./search.cjs")({run,wait,shot,sleep,w,label:LABEL});
      return app.exit(0);
    }
    if (process.env.UI_PREVIEW_CATALOG) {
      await require("./catalog.cjs")({run,wait,shot,sleep,w,label:LABEL});
      return app.exit(0);
    }
    if (process.env.UI_PREVIEW_ALLOWANCES) {
      await require("./allowances.cjs")({run,wait,shot,sleep,w,label:LABEL});
      return app.exit(0);
    }
    if (process.env.UI_PREVIEW_CURSOR) {
      await require("./cursor.cjs")({run,wait,shot,sleep,w,label:LABEL});
      return app.exit(0);
    }
    if (process.env.UI_PREVIEW_CLOUD) {
      await require("./cloud-usage.cjs")({run,wait,shot,sleep,w,label:LABEL});
      return app.exit(0);
    }
    if (process.env.UI_PREVIEW_USAGE) {
      await require("./usage.cjs")({run,wait,shot,sleep,w,label:LABEL});
      return app.exit(0);
    }
    if (process.env.UI_PREVIEW_PLAN) {
      w.webContents.debugger.attach("1.3");
      await w.webContents.debugger.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true });
      for (const [theme, width] of [["light", 1250], ["dark", 970]]) {
        w.setSize(width, 840);
        await run(`localStorage.setItem("theme", ${JSON.stringify(theme)}); location.reload(); void 0`);
        await sleep(400);
        await wait('document.querySelector(".run-inspector")?.innerText.includes("Agent-relayed objective")', "peer attribution");
        await wait('document.querySelectorAll(".run-source").length === 2', "only successful tasks");
        for (const text of ["Check totals", "Read sample"]) {
          await run(`Array.from(document.querySelectorAll(".run-source")).find(b => b.textContent === ${JSON.stringify(text)}).click()`);
          await wait(`document.activeElement.matches(".t-row") && document.activeElement.innerText.includes(${JSON.stringify(text)})`, "focus on the task source");
          await wait('!document.querySelector(".float-chip") && document.querySelector(".pane .ui-notice button")', "one return action");
          await shot(`${LABEL}-${theme}-${text.split(" ")[0]}`);
          await run('document.querySelector(".pane .ui-notice button").click()');
          await wait('document.activeElement.matches(".messages") && document.activeElement.innerText.includes("Later text 739") && Math.abs(document.activeElement.scrollHeight - document.activeElement.scrollTop - document.activeElement.clientHeight) < 2', "focus and scroll at the latest message");
        }
      }
      // Reuse the disposable session to verify Workbench's contextual Settings entry.
      w.setSize(1280, 900);
      await run("const destination=new URL(location.href);destination.searchParams.set('view','workspace');location.href=destination.href;void 0");
      const settings = "document.querySelector('.sessionTitle [aria-haspopup=menu]')";
      await wait(settings, "session settings in Workbench");
      await shot("workspace");
      await run(settings + ".click();void 0");
      const usage = "[...document.querySelectorAll('[role^=menuitem]')].find(item=>item.textContent.includes('View usage'))";
      await wait(usage, "session actions");
      await shot("session");
      await run(usage+".click();void 0");
      await wait("document.querySelector('.modal.settings[data-section=usage] .usage-page h2')?.innerText.includes('Claude')", "contextual provider in Usage");
      console.log("Run Plan peer attribution, parallel sources, focus, return to latest and Workbench settings passed.");
      return app.exit(0);
    }
    if (process.env.UI_PREVIEW_PREFERENCES) {
      if (chrome) await require("./settings-caption.cjs")({run, wait, w, sleep});
      await require("./preferences.cjs")({run, wait, shot, sleep, w, label: LABEL});
      return app.exit(0);
    }
    if(process.env.UI_PREVIEW_AGENTS){
      await require("./agents.cjs")({run,wait,shot,sleep,w,holdHooks,releaseHooks,failRead:path=>{failing=path}});
      return app.exit(0);
    }
    const failures = [];
    // Only release the lower edge. A static backdrop becomes a child of the Workbench grid
    // and squeezes the entire dialog into the sidebar, giving false overflow reports.
    const expandSettings = async (width, height) => {
      const original = await run(`(() => {
        const dialog = document.querySelector('.modal.settings');
        const panel = document.querySelector('#settings-panel');
        const size = [dialog.clientWidth, panel.scrollWidth - panel.clientWidth];
        const style = document.createElement('style');
        style.id = 'preview-full';
        style.textContent = '.settings-frame{bottom:auto!important}.modal.settings{height:auto!important;max-height:none!important}.settings-panel{overflow:visible!important}';
        document.head.append(style);
        return size;
      })()`);
      if (original[1] > 1) failures.push("Settings panel overflow before full capture at " + width);
      await sleep(300);
      const full = await run("Math.ceil(document.querySelector('.modal.settings').getBoundingClientRect().height) + 40");
      w.setSize(width, Math.max(height, full));
      await sleep(500);
      if (await run("document.querySelector('.modal.settings').clientWidth") !== original[0])
        failures.push("Full capture changed the dialog width at " + width);
    };
    if (process.env.UI_PREVIEW_COMPAT) {
      w.webContents.debugger.attach("1.3");
      await w.webContents.debugger.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true });
    }

    for (const theme of process.env.UI_PREVIEW_SHOTS ? ["light", "dark"] : []) {
      for (const [size, [width, height]] of Object.entries(SIZES)) {
        w.setSize(width, height);
        await run(`localStorage.setItem("theme", ${JSON.stringify(theme)}); location.reload(); void 0`);
        await sleep(400);
        await wait("document.querySelector('[aria-label=Settings]')", "the workbench after reload");
        await run("document.querySelector('[aria-label=Settings]').click()");
        await wait("document.querySelector('.modal.settings')", "Settings");
        for (const page of PAGES) {
          await visit(page);
          await sleep(page === "agents" ? 1500 : 700);
          if (process.env.UI_PREVIEW_COMPAT) {
            const card = "document.querySelector('[aria-label=\"Local compatibility\"]')";
            await wait(card, "compatibility card");
            const first = card + ".querySelector('summary')";
            await run(first + ".focus()");
            w.webContents.sendInputEvent({ type: "keyDown", keyCode: "Space" });
            w.webContents.sendInputEvent({ type: "keyUp", keyCode: "Space" });
            await wait(first + ".parentElement.open", "keyboard disclosure");
            await run(card + ".querySelector('details details').open = true; void 0");
            if (await run(card + ".scrollWidth > " + card + ".clientWidth + 1")) failures.push(theme + " " + size + " identity overflow");
            await shot(`${LABEL}-${theme}-${size}-identity`);
            await run(card + ".querySelector('details').open = false; void 0");
            await run(card + ".querySelectorAll('details').forEach(d => { if (d.innerText.includes('Offline check history') || d.textContent.includes('Staged copy integrity')) d.open = true; })");
            await wait(card + ".innerText.includes('Failed. Blocked.')", "failure advice");
            const clipped = await run("[..." + card + ".querySelectorAll('.ui-status-value')].some(el => el.clientWidth && el.scrollWidth > el.clientWidth + 1)");
            if (clipped) failures.push(theme + " " + size + " clipped compatibility advice");
          }
          await shot(`${LABEL}-${theme}-${size}-${page}`);
          if (page === "agents" || page === "capabilities") await require("./api-route.cjs")({
            run, wait, shot, page, prefix: `${LABEL}-${theme}-${size}`,
            key: keyCode => {
              w.webContents.sendInputEvent({ type: "keyDown", keyCode });
              if (keyCode === "Enter") w.webContents.sendInputEvent({ type: "char", keyCode: "\r" });
              w.webContents.sendInputEvent({ type: "keyUp", keyCode });
            },
          });
          if (page === "billing") {
            const rows = "Array.from(document.querySelectorAll('.billing-name'))";
            await wait(`${rows}.some(el => el.textContent.includes('Antigravity CLI'))`, "separate CLI billing row");
            await run(`${rows}.find(el => el.textContent.includes('Antigravity CLI')).scrollIntoView({block:'center'}); void 0`);
            await shot(`${LABEL}-${theme}-${size}-antigravity-billing`);
            const form = "document.querySelector('select[aria-labelledby=grok-mode]').closest('form')";
            await wait("document.querySelector('select[aria-labelledby=grok-mode] option[value=provider]')", "owner launcher billing discovery");
            await run(`${form}.closest('details').open = true; void 0`);
            await run(`(() => {
              const s = ${form}.querySelector('select');
              s.value = 'provider'; s.dispatchEvent(new Event('change', {bubbles:true}));
            })()`);
            const consent = `${form}.querySelector('.ui-notice--warning input[type=checkbox]')`;
            const save = `${form}.querySelector('.billing-save .ui-button--primary')`;
            await wait(`${consent} && ${save}?.disabled && ${form}.innerText.includes('automatic refills')`, "unchecked charge acceptance");
            await run(`${save}.scrollIntoView({block:'end'}); void 0`);
            await shot(`${LABEL}-${theme}-${size}-provider-managed`);
            await run(`${consent}.click(); void 0`);
            await wait(`!${save}.disabled`, "explicit consent enables Save");
            await run(`${consent}.click(); void 0`);
            await wait(`${save}.disabled`, "clearing consent disables Save");
            // Older builds photographed for comparison had no Discard.
            await run(`${form}.querySelector('.billing-save .ui-button:not(.ui-button--primary)')?.click(); void 0`);
          }
          if (page === "agents") {
            await run("document.querySelector('.agent-nav [data-agent=grok]').click();void 0");
            await wait("document.querySelector('.agent-pane:not([hidden]) [data-profile=grok]')");
            const countGrok = "document.querySelectorAll('#settings-panel .agent-profile[data-profile=grok]').length";
            const grokDetails = "(document.querySelector('#settings-panel [aria-label=\"Grok Build · Trusted Local\"]')?.closest('details'))";
            const picker = "document.querySelector('#settings-panel .agent-profile[aria-label=\"Cursor (Grok Build)\"]')";
            const auto = picker + ".querySelector('[role=switch][aria-labelledby=grok-acp-startup]')";
            const integration = picker + ".querySelector('.agent-details')";
            const drawer = await run(integration+".tagName==='DIALOG'");
            const toggleDetails = async (open) => {
              if (await run(integration+".open")===open) return;
              if (!drawer) return run(integration+".open="+open+";void 0");
              await run(picker+".querySelector('"+(open?".details-open":".agent-details .ui-dialog-head button")+"').click();void 0");
              await wait(integration+".open==="+open);
            };
            if (await run(countGrok) !== 1) failures.push(theme+" "+size+" expected one Grok card");
            await wait(auto, "Grok startup switch");
            // Chromium can report layout boxes for children of closed details. Check the
            // disclosure and the controls actually outside its hidden body separately.
            const compact = await run(`(() => {
              const card = ${picker};
              const outside = selector => [...card.querySelectorAll(selector)].filter(el=>!el.closest('details,.agent-details')).length;
              const details = card.querySelector('.agent-details');
              return {status:outside('.agent-hero'), rows:outside('.ui-row'), api:outside('[aria-labelledby=grok-api] .ui-row'), switches:outside('[role=switch]'),
                meta:outside('.summary-stats,.agent-usage'), fields:outside('select,input'), open:details.open,
                disclosure:card.querySelector('.details-open,.agent-details>summary span').textContent.trim(),
                overflow:card.scrollWidth>card.clientWidth+1, help:!!document.getElementById(${auto}.getAttribute('aria-describedby'))?.textContent};
            })()`);
            if (compact.status!==1 || compact.rows!==1+Number(drawer) || compact.api!==Number(drawer) || compact.switches!==1 || compact.meta!==1 || compact.fields || compact.open ||
                compact.disclosure!=="Integration details" || compact.overflow || !compact.help) failures.push(theme+" "+size+" Grok card: "+JSON.stringify(compact));
            await run(picker+".scrollIntoView({block:'center'});void 0");
            await shot(`${LABEL}-${theme}-${size}-grok-card`);
            await run(picker+".querySelector('.details-open,.agent-details>summary').focus();void 0");
            w.webContents.sendInputEvent({type:"keyDown",keyCode:"Space"});
            w.webContents.sendInputEvent({type:"keyUp",keyCode:"Space"});
            await wait(integration+".open", "Integration details by keyboard");
            if (await run(picker+".innerText.includes('Managed helper')") || !await run("!!"+grokDetails)) failures.push("Expected only Trusted Local in Offline sessions");
            if (await run(grokDetails+"?.open")) failures.push("Offline controls opened automatically");
            if (await run("!!"+grokDetails)) await run(grokDetails+".open=true;void 0");
            const duration = "[...document.querySelectorAll('[data-profile=duration-preview] summary')].find(el => el.textContent.includes('Session duration'))";
            if (drawer) await toggleDetails(false);
            if (await run("!!" + duration)) {
              if (!await run("!!document.querySelector('.agent-nav [data-agent=duration-preview]')")) {
                await run("document.querySelector('.catalog-open').click();void 0");
                await wait("document.querySelector('dialog[open] .ui-segmented')");
                await run("document.querySelector('dialog[open] .ui-segmented button:last-child').click();void 0");
                const addPreview = "document.querySelector('[data-integration=duration-preview] button')";
                await wait(addPreview,"preview shortcut");
                await run(addPreview+".click();void 0");
              } else await run("document.querySelector('.agent-nav [data-agent=duration-preview]').click();void 0");
              await wait("document.querySelector('.agent-pane:not([hidden]) [data-profile=duration-preview]')");
              if(drawer) await run(duration+".closest('.agent-profile').querySelector('.details-open').click();void 0");
              else await run(duration+".closest('.agent-details').open=true;void 0");
              await run(duration + ".focus()");
              w.webContents.sendInputEvent({ type: "keyDown", keyCode: "Space" });
              w.webContents.sendInputEvent({ type: "keyUp", keyCode: "Space" });
              const editor = duration + ".parentElement";
              await wait(editor + ".open", "session duration by keyboard");
              await run(editor + ".scrollIntoView({block:'center'}); void 0");
              w.webContents.sendInputEvent({ type: "keyDown", keyCode: "Tab" });
              w.webContents.sendInputEvent({ type: "keyUp", keyCode: "Tab" });
              await wait(editor + ".querySelector('input') === document.activeElement", "session duration field focus");
              if (await run(editor + ".scrollWidth > " + editor + ".clientWidth + 1")) failures.push(theme + " " + size + " duration overflow");
              await shot(`${LABEL}-${theme}-${size}-duration`);
              if(drawer) await run(duration+".closest('.agent-details').querySelector('.ui-dialog-head button').click();void 0");
              await run(editor + ".open = false; document.querySelector('.agent-nav [data-agent=grok]').click();void 0");
            }
            if (await run("!!"+grokDetails)) await run(grokDetails+".open=false;void 0");
            if(await run(picker+" !== null")){
              if (await run(picker+".innerText.includes('Startup is set for')")) {
                await run(picker+".querySelector('[name=grok-mode]').click();void 0");
                await wait(picker+".querySelector('[role=option][value=team]')");
                if(await run(picker+".querySelectorAll('[role=option]').length!==1"))failures.push("Another release can reuse Team startup");
                await run(picker+".querySelector('[name=grok-mode]').click();void 0");
                await run(picker+".scrollIntoView({block:'start'});void 0");
                await shot(`${LABEL}-${theme}-${size}-team-attached`);
                await run(auto+".click();void 0");
                await wait(auto+".getAttribute('aria-checked')==='false'", "startup target cleared");
              }
              await run(picker+".scrollIntoView({block:'center'});void 0");
              if (await run(picker+".innerText.includes('Trusted Local only')")) {
                await toggleDetails(false);
                await run(picker+".scrollIntoView({block:'center'});void 0");
                await shot(`${LABEL}-${theme}-${size}-grok-local`);
                if(!drawer) await toggleDetails(true);
              }
              const select = picker+".querySelector('[name=grok-mode]')";
              const choose=async (trigger,value)=>{
                await wait("!"+trigger+".disabled");
                await run(trigger+".scrollIntoView({block:'center'});void 0");
                if(await run(trigger+".getAttribute('aria-expanded')!=='true'"))await run(trigger+".click();void 0");
                const row=picker+".querySelector('[role=option][value=\""+value+"\"]')";
                await wait(row);
                await run(row+".click();void 0");
                await wait(trigger+".value==='"+value+"'");
              };
              const save=async ()=>{
                await run(button("Save changes")+".click();void 0");
                const confirm=picker+".querySelector('dialog[open] .ui-button--primary')";
                await wait(confirm,"Review before saving");
                await run(confirm+".click();void 0");
                await wait(button("Remove selection"),"Saved selection");
              };
              const button = label => `[...${picker}.querySelectorAll('button')].find(b=>b.textContent.includes('${label}'))`;
              if(await run(select+" !== null")){
                await choose(select,"trial");
                await wait(`!${button("Save changes")}.disabled`);
                await run(picker+".scrollIntoView({block:'center'}); void 0");
                await shot(`${LABEL}-${theme}-${size}-release`);
                await save();
              }
              await wait(picker+".innerText.includes('Remove selection')");
              const trust = "document.querySelector('#profile-grok-native-risk')";
              await wait(trust);
              if(drawer) await toggleDetails(true);
              await wait("document.querySelector('#settings-panel').innerText.includes('AC_GROK_OK_01')","single allowed prompt");
              await run(trust+".closest('[aria-label]').scrollIntoView({block:'center'});void 0");
              await shot(`${LABEL}-${theme}-${size}-consent`);
              if(drawer) await toggleDetails(false);
              await run(button("Remove selection")+".click();void 0");
              await wait(picker+".querySelector('.ui-confirm button')","remove confirmation");
              await run(`[...${picker}.querySelectorAll('button')].find(b=>/Confirm|Remove selection/.test(b.textContent)).click();void 0`);
              await wait("!"+select+".disabled");
              {
                await choose(select,"collaboration");
                await wait(`!${button("Save changes")}.disabled`);
                await save();
                const card = "document.querySelector('#profile-grok-native-collaboration-risk')?.closest('[aria-label]')";
                await wait(card);
                if(drawer) await toggleDetails(true);
                const trustButton = `[...${card}.querySelectorAll('button')].find(b=>b.textContent.includes('Trust this installation'))`;
                const choices = card + ".querySelectorAll('input[type=checkbox]:not(:disabled)')";
                await wait(choices+".length === 2", "separate collaboration approval");
                if (await run("!" + trustButton + ".disabled || document.querySelector('#settings-panel').innerText.includes('AC_GROK_OK_01')")) failures.push("collaboration inherits trial");
                await run(card+".scrollIntoView({block:'center'});void 0");
                await shot(`${LABEL}-${theme}-${size}-collaboration`);
                await run(choices+"[0].click();void 0");
                if (await run("!" + trustButton + ".disabled")) failures.push("filesystem approval alone permits collaboration");
                await run(choices+"[1].click();void 0");
                await wait("!" + trustButton + ".disabled","both approvals required");
                if(drawer) await toggleDetails(false);
                await run(button("Remove selection")+".click();void 0");
                await wait(picker+".querySelector('.ui-confirm button')");
                await run(`[...${picker}.querySelectorAll('button')].find(b=>/Confirm|Remove selection/.test(b.textContent)).click();void 0`);
                await wait("!"+select+".disabled");
              }
              {
                await choose(select,"team");
                await wait("!"+button("Save changes")+".disabled");
                const model=picker+".querySelector('[name=grok-model]')";
                const chooseModel=value=>choose(model,value);
                await run(button("Load account models")+".click();void 0");
                await wait(button("Refresh account models"));
                const options=[];
                for(const source of ["grok","unknown","external"]){
                 await run(picker+".querySelector('.agent-source-"+source+"').click();void 0");
                 await run(model+".click();void 0");
                 await wait(picker+".querySelector('[role=option]')");
                 options.push(...await run("[..."+picker+".querySelectorAll('[role=option]')].map(o=>[o.innerText,'"+source+"'])"));
                 await run(model+".click();void 0");
                 await wait(model+".getAttribute('aria-expanded')==='false'");
                }
                if(options.length!==10||options[0][0]!=="Grok 4.7"||options[1][0]!=="Grok 4.6"||options[0][1]!=="grok"||
                !options.some(([name,group])=>name==="GPT 5.4"&&group==="external")||
                !options.some(([name,group])=>name==="Composer 2.5"&&group==="unknown")||
                options.some(([name])=>name.includes("Workspace")||name.includes("personal")))failures.push("Model labels and groups: "+JSON.stringify(options));
                await chooseModel("gpt-5.4");
                await wait(button("Save changes")+".disabled && "+picker+".innerText.toLowerCase().includes('billed separately')","external billing before selection");
                await run(model+".scrollIntoView({block:'center'});void 0");
                await shot(`${LABEL}-${theme}-${size}-cursor-external`);
                const reviewCommand=await run(`[...${picker}.querySelectorAll('code')].map(el=>el.textContent).find(s=>s.includes(' --model gpt-5.4'))`);
                if (!reviewCommand?.includes(" --client 'C:\\Example\\Grok Build\\grok.exe' --workspace 'D:\\Example\\Workspace'")) failures.push("Missing reviewed installation or workspace");
                await choose(select,"trial");
                await wait(model+".value==='grok-4.7'", "trial reset");
                if(await run(picker+".querySelector('.agent-source-external').disabled!==true || !!"+button("Refresh account models"))) failures.push("Trial inherited conversation discovery");
                await choose(select,"team");
                await wait(button("Refresh account models"),"Team account list");
                await chooseModel("grok-4.6");
                if(!await run(button("Save changes")+".disabled && "+picker+".innerText.includes('separate review')")) failures.push("Discovery inherited approval");
                await chooseModel("grok-4.7");
                await wait("!"+button("Save changes")+".disabled && "+picker+".innerText.includes('allowance first')","reviewed Grok model");
                await run(model+".scrollIntoView({block:'center'});void 0");
                await shot(`${LABEL}-${theme}-${size}-cursor-models`);
                await save();
                await wait("document.querySelector('#profile-grok-native-team-risk')","Team profile");
                if (await run(countGrok) !== 1) failures.push("Team selection added a Grok card");
                await run(picker+".scrollIntoView({block:'start'});void 0");
                await shot(`${LABEL}-${theme}-${size}-team-release`);

                await wait(auto,"Team startup control");
                if(!await run(auto+".disabled")) failures.push("untrusted Team enables startup");
                await run(auto+".scrollIntoView({block:'center'});void 0");
                await shot(`${LABEL}-${theme}-${size}-team-startup`);
                const team = "document.querySelector('#profile-grok-native-team-risk').closest('[aria-label]')";
                if(drawer) await toggleDetails(true);
                const approvals = team+".querySelectorAll('input[type=checkbox]:not(:disabled)')";
                await wait(approvals+".length===2","Team approvals");
                await run(approvals+"[0].click();void 0");
                await run(approvals+"[1].click();void 0");
                await run(`[...${team}.querySelectorAll('button')].find(b=>b.textContent.includes('Trust this installation')).click();void 0`);
                await wait("!"+auto+".disabled","trusted Team startup switch");
                await toggleDetails(false);
                await run(auto+".click();void 0");
                await wait("document.activeElement.textContent==='Cancel'","safe initial focus");
                if(await run(picker+".scrollWidth > "+picker+".clientWidth+1 || !"+picker+".innerText.includes('billable turns')")) failures.push("Team startup warning missing or clipped");
                await run(picker+".scrollIntoView({block:'center'});void 0");
                await shot(`${LABEL}-${theme}-${size}-team-confirm`);
                await run("document.activeElement.click();void 0");
                await wait(auto+"===document.activeElement && "+auto+".getAttribute('aria-checked')==='false'","startup cancel restores focus");
                await run(auto+".click();void 0");
                await wait(button("Allow future starts"));
                await run(button("Allow future starts")+".click();void 0");
                await wait(auto+"?.getAttribute('aria-checked')==='true' && "+auto+"===document.activeElement","startup enabled and focus restored");
                // A held Enter follows focus from Confirm. Its repeated clicks must do nothing.
                await run(`(() => {
                  const el=${auto};
                  el.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',repeat:true,bubbles:true}));
                  el.click();
                  el.dispatchEvent(new KeyboardEvent('keyup',{key:'Enter',bubbles:true}));
                })()`);
                if (await run(auto+".disabled || "+auto+".getAttribute('aria-checked')!=='true'")) failures.push("Repeated Enter undid startup");
                // Begin a pointer press, then change the decision by a separate assistive click.
                await run(auto+".dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}));void 0");
                await run(auto+".click();void 0");
                await wait(auto+"?.getAttribute('aria-checked')==='false' && !"+auto+".disabled","startup off");
                await run(auto+".dispatchEvent(new MouseEvent('click',{detail:1,bubbles:true}));void 0");
                if (!(await run("!!"+auto))) failures.push("A press begun on On changed the new Off decision");
                if(!drawer) await toggleDetails(true);
                if(drawer) await toggleDetails(false);
                await run(button("Remove selection")+".click();void 0");
                await wait(picker+".querySelector('.ui-confirm button')");
                await run(`[...${picker}.querySelectorAll('button')].find(b=>/Confirm|Remove selection/.test(b.textContent)).click();void 0`);
                await wait("!"+select+".disabled");
              }
            }
            const profileCard = "document.querySelector('#settings-panel [aria-label=\"Grok Build · Trusted Local\"]')";
            if (await run(profileCard + " !== null")) {
              if(drawer) await toggleDetails(true);
              if (await run("!!"+grokDetails)) await run(grokDetails+".open=true;void 0");
              await run(`${profileCard}.scrollIntoView({block:'center'}); void 0`);
              await shot(`${LABEL}-${theme}-${size}-offline`);
              if(drawer) await toggleDetails(false);
              await run("document.querySelector('#settings-panel').scrollTop = 0; void 0");
            }
            // The whole page, every disclosure open, as one picture.
            await run(`(() => {
              for (const d of document.querySelectorAll('#settings-panel details')) d.open = true;
            })()`);
            await expandSettings(width, height);
            await shot(`${LABEL}-${theme}-${size}-agents-full`);
            w.setSize(width, height);
            await run("document.querySelector('#preview-full')?.remove(); for (const d of document.querySelectorAll('#settings-panel details')) d.open = false; void 0");
            await sleep(300);
          }
          if (page === "messaging") {
            // Agent tools (docs/mcp-readiness.md): the subpage with capture.mjs's synthetic sessions, the first
            // few rows' details open, as one picture; then back to the overview.
            await wait("document.querySelector('#ms-open-tools')", "the Agent tools row");
            await run("document.querySelector('#ms-open-tools').click()");
            await wait("document.querySelector('[aria-labelledby=ms-tools] .ms-list')", "the Agent tools page");
            await run(`(() => {
              [...document.querySelectorAll('[aria-labelledby=ms-tools] details')].forEach((d, i) => { d.open = [0, 3, 4, 5].includes(i); });
            })()`);
            await expandSettings(width, height);
            await shot(`${LABEL}-${theme}-${size}-messaging-tools`);
            const wide = await run(`(() => {
              const panel = document.querySelector('#settings-panel');
              const edge = panel.getBoundingClientRect().right + 1;
              return [...panel.querySelectorAll('*')].filter((el) => el.getClientRects().length && el.getBoundingClientRect().right > edge && getComputedStyle(el).position !== 'fixed')
                .slice(0, 3).map((el) => el.tagName.toLowerCase() + '.' + [...el.classList].join('.'));
            })()`);
            if (wide.length) failures.push(`${theme} ${size} messaging-tools: wider than the panel: ${wide.join(", ")}`);
            w.setSize(width, height);
            await run("document.querySelector('#preview-full')?.remove(); void 0");
            await run("document.querySelector('.manage-back').click()");
            await wait("document.querySelector('#ms-open-tools')", "the Messaging overview again");
            await sleep(300);
          }
          if (page === "knowledge") {
            // The project is enrolled by capture.mjs: show Shared Memory with Project Trusted's editor open.
            await wait("document.querySelector('.memory-policy input[value=project]')", "the policy editor");
            await run("document.querySelector('.memory-policy input[value=project]').click()");
            await sleep(400);
            await expandSettings(width, height);
            await shot(`${LABEL}-${theme}-${size}-knowledge-memory`);
            w.setSize(width, height);
            await run("document.querySelector('#preview-full')?.remove(); void 0");
            await sleep(300);
          }
          // Nothing on a page may be wider than its panel (narrow-window acceptance).
          const overflow = await run(`(() => {
            const panel = document.querySelector('#settings-panel');
            const edge = panel.getBoundingClientRect().right + 1;
            return [...panel.querySelectorAll('*')].filter((el) => {
              if (!el.getClientRects().length || el.getBoundingClientRect().right <= edge || getComputedStyle(el).position === 'fixed') return false;
              // A tab may scroll out of view. The rail and each individual tab must fit.
              const tab = el.closest('.agent-nav > button');
              if (tab && getComputedStyle(tab.parentElement).overflowX === 'auto' && tab.offsetWidth <= tab.parentElement.clientWidth) return false;
              return true;
            }).slice(0, 3).map((el) => el.tagName.toLowerCase() + '.' + [...el.classList].join('.') + " " + el.innerText?.slice(0,40));
          })()`);
          if (overflow.length) failures.push(`${theme} ${size} ${page}: wider than the panel: ${overflow.join(", ")}`);
        }
      }
    }

    if (process.env.UI_PREVIEW_CHECKS) {
      // A running synthetic Trusted Local session owns its workspace. Start refresh checks with an editable folder.
      process.send?.("edit-workspace");
      // Each page refresh (docs/ui-components.md, "Page refresh"): in the header, right before Close, named, with a
      // tooltip, turning while it reads, and no other refresh button on the page.
      const REFRESH = { agents: "Refresh agent status", billing: "Refresh usage and billing", capabilities: "Read account details again" };
      w.setSize(1100, 860);
      const key = (keyCode) => {
        w.webContents.sendInputEvent({ type: "keyDown", keyCode });
        w.webContents.sendInputEvent({ type: "keyUp", keyCode });
      };
      // An off-screen window never has the system's focus: emulate it, so keyboard focus is focus-visible as in the app.
      if (!w.webContents.debugger.isAttached()) w.webContents.debugger.attach("1.3");
      await w.webContents.debugger.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true });
      const native = await run("'interestForElement' in HTMLButtonElement.prototype");
      // Every check in each theme, so the pictures of the tooltip and the failure notice show both.
      for (const theme of ["light", "dark"]) {
        await run(`localStorage.setItem("theme", ${JSON.stringify(theme)}); location.reload(); void 0`);
        await sleep(400);
        await wait("document.querySelector('[aria-label=Settings]')", "the workbench after reload");
        await run("document.querySelector('[aria-label=Settings]').click()");
        await wait("document.querySelector('.modal.settings')", "Settings");
        const button = (label) => `document.querySelector('.settings-head-actions [aria-label="${label}"]')`;
        const open = async (page) => {
          await visit(page);
          await wait(button(REFRESH[page]), `the ${page} refresh button`);
          await wait(`${button(REFRESH[page])}.getAttribute('aria-busy') !== 'true'`, `the ${page} page to load`);
        };
        const refresh = async (page) => {
          await run(`${button(REFRESH[page])}.click(); void 0`);
          await sleep(100);
          await wait(`${button(REFRESH[page])}.getAttribute('aria-busy') !== 'true'`, `the ${page} refresh to finish`);
          await sleep(400);
        };
        const notice = (title) => run(`[...document.querySelectorAll('#settings-panel .ui-notice-title')].some((t) => t.textContent === ${JSON.stringify(title)})`);
        for (const page of Object.keys(REFRESH)) {
          await open(page);
          const order = await run("[...document.querySelectorAll('.settings-head-actions button,.manage-header [aria-label=\"Close settings\"]')].map((b) => b.getAttribute('aria-label'))");
          if (order[0] !== "Close settings" || order.at(-1) !== REFRESH[page]) failures.push(`${theme} ${page} header buttons: ${order.join(", ")}`);
          // React Activity keeps the Usage report mounted to restore its filters on Back.
          // Only that report may retain its own Refresh, and it must have no hit box.
          const extra = await run(`[...document.querySelectorAll('#settings-panel button')]
            .filter(b => !b.closest('.usage-workspace') || b.getClientRects().length)
            .map(b => b.textContent.trim()).filter(t => /^(check again|refresh)$/i.test(t))`);
          if (extra.length) failures.push(`${theme} ${page} still has its own ${extra.join(", ")} button`);
        }

        // The local Registry follows engine changes without a manual refresh. Expired evidence must stop
        // counting even if the engine cannot answer the recheck, then disappear on successful recovery.
        await open("capabilities");
        const accountAccess = "document.querySelector('#settings-panel').innerText.includes('Confirmed. Read')";
        process.send?.("temporary-entitlement");
        await wait(accountAccess, "a temporary account entitlement from the engine change");
        failing = "/api/registry";
        await wait(`!(${accountAccess})`, "the entitlement deadline while offline");
        failing = "";
        process.send?.("change");
        await wait("!document.querySelector('#settings-panel').innerText.includes('synthetic check')", "expired entitlement removed by the local read");

        // Agents, when only the launched sessions can't be read: the first read, a retry and the recovery each tell
        // the truth. No "updated" while anything failed; the Grok Build card comes back once the read works.
        const announced = () => run("document.querySelector('.settings-head-actions .ui-visually-hidden[role=status]')?.textContent ?? ''");
        const grok = "!!document.querySelector('#settings-panel input[name=workspace]')";
        await run(`document.querySelector('#settings-tab-general').click(); void 0`);
        failing = "/api/v1/workbench/launchers";
        await open("agents");
        if (!(await notice("Status not updated"))) failures.push(`${theme} agents: a first read without the launched sessions said nothing`);
        await refresh("agents");
        if (!(await notice("Status not updated"))) failures.push(`${theme} agents: a failed retry said nothing`);
        if ((await announced()) === "Agent status updated.") failures.push(`${theme} agents: a failed retry was announced as updated`);
        failing = "";
        await refresh("agents");
        if (await notice("Status not updated")) failures.push(`${theme} agents: the failure notice stayed after the recovery`);
        if (!(await run(grok))) failures.push(`${theme} agents: the recovery didn't bring the Grok Build card back`);
        if ((await announced()) !== "Agent status updated.") failures.push(`${theme} agents: the recovery wasn't announced: ${await announced()}`);

        // The same when a background read of the launched sessions starts while the page's own read is out, and
        // both fail: a newer read that failed too answers for nothing.
        await run(`document.querySelector('#settings-tab-general').click(); void 0`);
        overlap = 1;
        await open("agents");
        const entry = { notice: await notice("Status not updated"), reads: overlap - 1 };
        if (!entry.notice || entry.reads < 2) failures.push(`${theme} agents: overlapping failed reads on entry: ${JSON.stringify(entry)}`);
        overlap = 1;
        await refresh("agents");
        const retry = { notice: await notice("Status not updated"), announced: await announced(), reads: overlap - 1 };
        if (!retry.notice || retry.announced === "Agent status updated." || retry.reads < 2)
          failures.push(`${theme} agents: overlapping failed reads on a retry: ${JSON.stringify(retry)}`);
        overlap = 0;
        await refresh("agents");
        if ((await notice("Status not updated")) || !(await run(grok))) failures.push(`${theme} agents: no recovery after overlapping failed reads`);

        // Agents: a draft in the workspace field survives a refresh, and a failed one.
        await open("agents");
        await run("document.querySelector('.agent-nav [data-agent=grok]').click();void 0");
        await wait("document.querySelector('#settings-panel input[name=workspace]:enabled:not([readonly])')", "the editable workspace field");
        await run(`(() => {
          const field = document.querySelector('#settings-panel input[name=workspace]');
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, 'D:\\\\work\\\\draft');
          field.dispatchEvent(new Event('input', { bubbles: true }));
        })()`);
        const workspace = () => run("document.querySelector('#settings-panel input[name=workspace]')?.value");
        await refresh("agents");
        if ((await workspace()) !== "D:\\work\\draft") failures.push(`${theme} agents: the workspace draft was lost on refresh: ${await workspace()}`);
        failing = "/api/hooks";
        await refresh("agents");
        failing = "";
        if (!(await notice("Status not updated"))) failures.push(`${theme} agents: a failed refresh said nothing`);
        if ((await workspace()) !== "D:\\work\\draft") failures.push(`${theme} agents: the workspace draft was lost on a failed refresh: ${await workspace()}`);
        await shot(`${LABEL}-${theme}-wide-agents-refresh-failed`);
        await refresh("agents");
        if (await notice("Status not updated")) failures.push(`${theme} agents: the failure notice stayed after a refresh that worked`);
        // With the card shown and a draft in it, a refresh that can't read the launched sessions keeps both, and says so.
        failing = "/api/v1/workbench/launchers";
        await refresh("agents");
        failing = "";
        if (!(await notice("Status not updated"))) failures.push(`${theme} agents: a refresh with stale launched sessions said nothing`);
        if ((await announced()) === "Agent status updated.") failures.push(`${theme} agents: a refresh with stale launched sessions was announced as updated`);
        if ((await workspace()) !== "D:\\work\\draft" || !(await run(grok))) failures.push(`${theme} agents: a refresh with stale launched sessions lost the card or its draft`);
        overlap = 1;
        await refresh("agents");
        const shown = { notice: await notice("Status not updated"), announced: await announced(), reads: overlap - 1, draft: await workspace(), card: await run(grok) };
        overlap = 0;
        if (!shown.notice || shown.announced === "Agent status updated." || shown.reads < 2 || shown.draft !== "D:\\work\\draft" || !shown.card)
          failures.push(`${theme} agents: overlapping failed reads with the card shown: ${JSON.stringify(shown)}`);
        await refresh("agents");

        // The inert preview check must never carry its own consent over to the session.
        const card = "document.querySelector('#settings-panel [aria-label=\"Grok Build · Trusted Local\"]')";
        if (await run(card + " !== null")) {
          const drawer = card + ".closest('dialog.agent-details')";
          if(await run("!!"+drawer)) {
            await run(card + ".closest('.agent-profile').querySelector('.details-open').click();void 0");
            await wait(drawer + ".open", "offline profile drawer");
          }
          await run(`for(let d=${card}.closest("details");d;d=d.parentElement.closest("details")) d.open=true;void 0`);
          const ack = card + ".querySelector('input[type=checkbox]')";
          const check = `[...${card}.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Run offline check')`;
          const allow = `[...${card}.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Allow offline use')`;
          if (await run(`!!${check}`)) {
            if (!(await run(`!${ack}.checked && ${check}.disabled`))) failures.push(`${theme} offline check: missing opt-in`);
            await run(`${ack}.click(); void 0`);
            await wait(`!${check}.disabled`, "enable the inert check");
            await run(`${check}.click(); void 0`);
            await wait(`!!${allow} && !${ack}.disabled`, "separate session decision");
          }
          const locked = `${card}.querySelector('button[type=submit]').disabled`;
          const switches = `[...${card}.querySelectorAll('[role=switch]')]`;
          if (!(await run(`!${ack}.checked && ${allow}.disabled && ${locked} && ${switches}.length === 3 && ${switches}.every((s) => s.disabled)`)))
            failures.push(`${theme} offline profile: permissions must start disabled`);
          await run(`${ack}.focus(); void 0`);
          key("Space");
          await wait(`${ack}.checked && !${allow}.disabled`, "risk acknowledgement by keyboard");
          key("Tab");
          await sleep(150);
          if (!(await run(`document.activeElement === ${allow} && ${locked}`))) failures.push(`${theme} offline profile: acknowledgement or Tab`);
          await run(`${ack}.click(); void 0`);
          if(await run("!!"+drawer)){
            await run(drawer + ".querySelector('.ui-dialog-head button').click();void 0");
            await wait("!" + drawer + ".open", "close offline profile");
          }
        } else failures.push(`${theme} offline profile: card missing`);

        // Usage & Billing: an unsaved change to the global defaults survives a refresh, and a failed one.
        await open("billing");
        const only = "document.querySelector('.billing-page .billing-editor select[name=billing-mode]')";
        await wait(only, "the billing mode selector");
        if (await run(`${only}.disabled`)) failures.push(`${theme} billing: the editor is read-only; the window isn't signed in as the app`);
        await run(`${only}.value="strict"; ${only}.dispatchEvent(new Event("change",{bubbles:true})); void 0`);
        await sleep(200);
        const draft = () => run(`({ on: ${only}?.value==="subscription", save: [...document.querySelectorAll('#settings-panel button')].some((b) => b.textContent.trim() === 'Save defaults') })`);
        const before = await draft();
        if (before.on !== false || !before.save) failures.push(`${theme} billing: the draft didn't start: ${JSON.stringify(before)}`);
        await refresh("billing");
        const kept = await draft();
        if (kept.on !== false || !kept.save) failures.push(`${theme} billing: the draft was lost on refresh: ${JSON.stringify(kept)}`);
        failing = "/api/v1/billing";
        await refresh("billing");
        failing = "";
        if (!(await notice("Usage and billing not updated"))) failures.push(`${theme} billing: a failed refresh said nothing`);
        const after = await draft();
        if (after.on !== false || !after.save) failures.push(`${theme} billing: the draft was lost on a failed refresh: ${JSON.stringify(after)}`);
        await shot(`${LABEL}-${theme}-wide-billing-refresh-failed`);
        await refresh("billing");
        if (await notice("Usage and billing not updated")) failures.push(`${theme} billing: the failure notice stayed after a refresh that worked`);
        // The acknowledgement a monitored budget asks for: a consent Checkbox in a warning Notice (never saved).
        await run(`(() => {
          const mode = document.querySelector('.billing-page .billing-editor select');
          mode.value = 'monitored';
          mode.dispatchEvent(new Event('change', { bubbles: true }));
        })()`);
        // (Before 131d3e0 the acknowledgement was itself a notice-styled label.)
        const ack = "document.querySelector('.billing-page :is(.ui-notice--warning .ui-checkbox, .ui-notice--warning.ui-checkbox)')";
        await wait(ack, "the risk acknowledgement");
        await run(`${ack}.scrollIntoView({ block: 'center' }); void 0`);
        await shot(`${LABEL}-${theme}-wide-billing-acknowledgement`);
        await require("./billing.cjs")({w, key, wait, run, open, refresh, shot, sleep, theme, label: LABEL});

        // Escape inside an inline confirmation cancels it and gives the focus back to its button. Settings stays open
        // until the next Escape. Nothing is withdrawn.
        await run(`document.querySelector('#settings-tab-knowledge').click(); void 0`);
        const withdraw = "[...document.querySelectorAll('#settings-panel button')].find((b) => b.textContent.trim() === 'Withdraw enrollment')";
        await wait(withdraw, "Withdraw enrollment");
        await run(`${withdraw}.click(); void 0`);
        await wait("document.querySelector('#settings-panel .ui-confirm') && document.activeElement?.textContent.trim() === 'Cancel'", "the confirmation");
        key("Escape");
        await sleep(400);
        const asked = await run(
          "({ confirm: !!document.querySelector('#settings-panel .ui-confirm'), open: !!document.querySelector('.modal.settings'), focus: document.activeElement?.textContent.trim() })",
        );
        if (asked.confirm || !asked.open || asked.focus !== "Withdraw enrollment") failures.push(`${theme} Escape in a confirmation: ${JSON.stringify(asked)}`);
        key("Escape");
        await sleep(400);
        if (await run("!!document.querySelector('.modal.settings')")) failures.push(`${theme} the Escape after a cancelled confirmation did not close Settings`);
        await run("document.querySelector('[aria-label=Settings]').click()");
        await wait("document.querySelector('.modal.settings')", "Settings again");

        // The directory opens a specific editor, including when leaving another nested view.
        const search = async (phrase) => {
          await run("document.querySelector('.settings-browse').click();void 0");
          await wait("document.activeElement.matches('.settings-directory input')");
          await w.webContents.insertText(phrase);
          await wait(`document.activeElement.value===${JSON.stringify(phrase)}`);
          key("Enter");
          await wait("!document.querySelector('dialog[open]')");
        };
        await search("session pairs");
        await wait("document.activeElement.id==='settings-title' && document.activeElement.innerText==='Session pairs'", "open session pair editor");
        await search("Grok budget");
        await wait("document.getElementById('budget-grok')?.closest('details')?.open && document.activeElement.contains(document.getElementById('budget-grok'))", "from a subpage to a specific provider budget");
        await visit("usage");
        // Traverse the sidebar and contextual controls in document order to the page refresh.
        for (const page of Object.keys(REFRESH)) {
          await open(page);
          await run("document.querySelector('.management-rail [aria-current]').focus()");
          for(let step=0;step<16;step++){
            key("Tab");
            await sleep(75);
            if(await run("document.activeElement==="+button(REFRESH[page])))break;
          }
          await sleep(1200);
          const focused = await run("document.activeElement?.getAttribute('aria-label')");
          if (focused !== REFRESH[page]) failures.push(`${theme} ${page}: Tab from the section list reached: ${focused}`);
          const tip = await run("(() => { const t = document.querySelector('.settings-head-actions .ui-tooltip:popover-open'); return t ? t.textContent : null })()");
          if (tip !== REFRESH[page]) {
            const why = await run(`(() => {
              const b = document.activeElement;
              return JSON.stringify({ focusVisible: b?.matches(':focus-visible'), hasFocus: document.hasFocus(), target: b?.interestForElement?.id ?? null });
            })()`);
            failures.push(`${theme} ${page}: tooltip on keyboard focus (${native ? "interestfor" : "script fallback"}): ${tip} ${why}`);
          }
          await shot(`${LABEL}-${theme}-wide-${page}-tooltip`);
        }
        // Escape closes the tooltip first, and only the next Escape closes Settings.
        key("Escape");
        await sleep(400);
        const state = await run("({ tip: !!document.querySelector('.ui-tooltip:popover-open'), open: !!document.querySelector('.modal.settings') })");
        if (state.tip || !state.open) failures.push(`${theme} first Escape: tooltip open ${state.tip}, settings open ${state.open}`);
        key("Escape");
        await sleep(400);
        if (await run("!!document.querySelector('.modal.settings')")) failures.push(`${theme} the second Escape did not close Settings`);
      }
      // Reduced motion: nothing turns, and a busy icon stays visibly busy.
      await w.webContents.debugger.sendCommand("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
      const still = await run(`(() => {
        const icon = document.createElement('span'); icon.className = 'ui-spin';
        const spinner = document.createElement('span'); spinner.className = 'ui-spinner';
        document.body.append(icon, spinner);
        const seen = [getComputedStyle(icon).animationName, getComputedStyle(spinner).animationName, getComputedStyle(icon).opacity];
        icon.remove(); spinner.remove();
        return seen;
      })()`);
      if (still[0] !== "none" || still[1] !== "none" || Number(still[2]) >= 1) failures.push(`reduced motion: ${still.join(", ")}`);
      await w.webContents.debugger.sendCommand("Emulation.setEmulatedMedia", { features: [] });
      console.log(`Checks ran with the ${native ? "native interestfor" : "script fallback"} tooltip.`);
    }

    if (failures.length) {
      console.error(failures.join("\n"));
      app.exit(1);
    } else {
      console.log(`Saved ${LABEL} screenshots to ${OUT}`);
      app.exit(0);
    }
  })
  .catch((e) => {
    console.error(e);
    app.exit(1);
  });
