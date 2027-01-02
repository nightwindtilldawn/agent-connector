// Launched by setup-desktop.mjs after build:web. No real profile or provider calls.
import { app, BrowserWindow, screen } from "electron";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as wait } from "node:timers/promises";
import assert from "node:assert/strict";
import { setupWindow, spendingSummary } from "../../app/api-setup.mjs";
import { titleBarOptions } from "../../app/titlebar.mjs";

function checkOverlay(host, dialog) {
  const expected = host.getContentBounds();
  const actual = dialog.getBounds();
  // Windows can round the far edge out by one DIP on a fractional-scale display.
  const rounding = Number.isInteger(screen.getDisplayMatching(expected).scaleFactor) ? 0 : 1;
  assert.equal(actual.x, expected.x);
  assert.equal(actual.y, expected.y);
  for (const side of ["width", "height"]) {
    const extra = actual[side] - expected[side];
    assert.ok(extra >= 0 && extra <= rounding, `Overlay ${side} ${actual[side]} over ${expected[side]}`);
  }
}

const root = mkdtempSync(join(tmpdir(), "ac-test-private-settings-"));
const output = join(import.meta.dirname, "../../dist/api-setup-check");
mkdirSync(output, { recursive: true });
app.setPath("userData", join(root, "desktop"));
app.commandLine.appendSwitch("disable-background-networking");
app.disableHardwareAcceleration();
app.on("window-all-closed", () => {});
app.whenReady().then(async () => {
  console.log("Checking isolated desktop setup.");
  let win;
  const node = process.env.AC_SETUP_NODE;
  if (!node) throw Error("Run setup-desktop.mjs.");
  const run = (script) => win.webContents.executeJavaScript(script);
  async function until(condition) {
    for (let i = 0; i < 650; i++) {
      const result = await run(condition);
      if (result) return result;
      await wait(75);
    }
    throw Error("Timeout during " + condition + " / " + (await run("document.body.innerText.slice(0,160)")));
  }
  const snap = async (name) => {
    await wait(250);
    assert.ok(await run("document.documentElement.scrollWidth<=innerWidth"));
    writeFileSync(join(output, name + ".png"), (await win.webContents.capturePage()).toPNG());
  };
  async function open(provider, theme = "light", workspace=false) {
    win?.destroy();
    win = await setupWindow({ provider, node, theme, root, workspace, check: true });
    await until('!!document.querySelector("input[type=password]")');
    assert.equal(await run("typeof window.agentConnector"), "undefined");
    assert.equal(await run("document.querySelector('input').value"), "");
    assert.equal(await run("Object.keys(window.privateApiSetup).sort().join()"), "claude,preview,read,save");
  }
  async function type(i, value) {
    await run(
      "(()=>{const el=document.querySelectorAll('input')[" +
        i +
        "]; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el," +
        JSON.stringify(value) +
        ");el.dispatchEvent(new Event('input',{bubbles:true}));})()",
    );
  }
  async function click(text) {
    const target = "[...document.querySelectorAll('button')].find(b=>b.innerText.trim()===" + JSON.stringify(text) + ")";
    await until(
      target + "?.getAttribute('aria-disabled')==='false'||(" + target + "&&!" + target + ".disabled&&" + target + ".getAttribute('aria-disabled')!=='true')",
    );
    await run(target + ".click()");
  }

  let result = 1;
  try {
    // An Admin key must never outlive its scope or its saved account.
    async function reportDraft() {
      await run("document.querySelector('details').open=true");
      await type(4,"wrkspc_Example");
      await type(5,"sk-ant-admin-sample-only");
      await type(4,"wrkspc_Changed");
      assert.equal(await run("document.querySelector('[name=reporting-key]').value"),"");
      await type(5,"sk-ant-admin-sample-only");
    }
    // A key that only reads usage: kept with the engine's data, with no budget, chat or account.
    {
      const data=join(root,"engine-data");
      mkdirSync(data);
      const over=new BrowserWindow({show:false,width:820,height:690,...titleBarOptions("light")});
      await over.loadURL("data:text/html,<title>Settings</title>");
      for(const [theme,zoom] of [["light",1],["dark",1],["light",2]]){
        over.webContents.setZoomFactor(zoom);
        win=await setupWindow({parent:over,provider:"cursor-cloud",node,theme,root:data,check:true});
        checkOverlay(over,win);
        await until("!!document.querySelector('dialog[open] input[type=password]')");
        assert.equal(await run("document.querySelectorAll('input').length"),1);
        assert.equal(await run("window.privateApiSetup.preview({action:'open',revision:'none'})"),null);
        assert.equal(await run("window.privateApiSetup.save({action:'save',provider:'openai-api',revision:'none',key:'synthetic-wrong-window'})"),null);
        if(theme==="light"&&zoom===1){
          await snap("usage-key-new");
          await type(0,"short");
          await click("Save key");
          await until("document.body.innerText.includes('The key wasn’t changed')");
          await type(0,"synthetic-cursor-usage-key");
          await click("Save key");
          await until("document.body.innerText.includes('Key saved')");
          assert.equal(await run("document.querySelector('input').value+document.body.innerText.includes('synthetic')"),"false");
        }
        await until("document.body.innerText.includes('Remove key')");
        await snap("usage-key-"+theme+"-"+zoom);
        if(zoom===2){
          await click("Remove key");
          await until("document.body.innerText.includes('Remove this key')");
          await snap("usage-key-remove");
          await run("[...document.querySelectorAll('button')].filter(b=>b.innerText.trim()==='Remove key').at(-1).click()");
          await until("document.body.innerText.includes('Key removed')");
        }
        win.destroy();
      }
      over.destroy();
      win=undefined;
      assert.ok(existsSync(join(data,"api-accounts","accounts.sqlite")));
      assert.ok(!existsSync(join(root,"AgentConnector-API-Setup")),"apart from the paid accounts");
      console.log("Passed the usage key window.");
      if(process.env.AC_SETUP_ONLY==="usage-key"){ result=0; return; }
    }
    await open("claude-agent");
    await type(0,"sk-ant-synthetic-private-1234");
    await type(1,"1.00");
    await type(2,"0.25");
    await click("Save key and limits");
    await until("document.body.innerText.includes('Saved on this computer')");
    await reportDraft();
    await type(0,"sk-ant-synthetic-rotated1234");
    await click("Replace key and save");
    await until("document.body.innerText.includes('Saved on this computer')");
    assert.equal(await run("document.querySelectorAll('input')[4].value+document.querySelectorAll('input')[5].value"),"");
    await reportDraft();
    await click("Remove key");
    await until("document.body.innerText.includes('Remove this key')");
    await click("Remove key");
    await until("document.body.innerText.includes('Key removed')");
    await type(0,"sk-ant-synthetic-new-1234");
    await click("Save key and limits");
    await until("document.body.innerText.includes('Saved on this computer')");
    assert.equal(await run("document.querySelectorAll('input')[4].value+document.querySelectorAll('input')[5].value"),"");
    await snap("claude-setup");
    const summary=async()=> (await spendingSummary(node,root)).find(r=>r.id==="claude-agent");
    const previous=await summary();
    assert.equal(previous.limits.saved,true);
    assert.equal(previous.ledger,null);
    const host=new BrowserWindow({show:false,width:820,height:690,...titleBarOptions("dark")});
    host.setMenuBarVisibility(false);
    await host.loadURL("data:text/html,<title>Settings</title>");
    for(const theme of ["light","dark"]){
      win.destroy();
      const zoom=theme==="light"?1.25:1;
      host.webContents.setZoomFactor(zoom);
      win=await setupWindow({parent:host,provider:"claude-agent",node,theme,root,limitsOnly:true,check:true});
      assert.ok(win.isModal());
      checkOverlay(host,win);
      assert.equal(win.webContents.getZoomFactor(),zoom);
      await until("!!document.querySelector('dialog[open] input')");
      assert.equal(await run("!!document.querySelector('input[type=password]')"),false);
      assert.equal(await run("getComputedStyle(document.body).backgroundColor"),"rgba(0, 0, 0, 0)");
      assert.equal(await run("getComputedStyle(document.querySelector('.api-limit-overlay')).backgroundColor"),"rgba(0, 0, 0, 0)");
      assert.ok(await run("document.querySelector('dialog[open]').innerText.includes('Anthropic API')"));
      await snap("limits-"+theme);
      await type(1,"99999999");
      await until("document.body.innerText.includes('Exceeds monthly')");
      await click("Cancel");
      await click("Keep editing");
      assert.equal(await run("document.querySelectorAll('input')[1].value"),"99999999");
      if(theme==="dark"){
        host.setContentSize(640,940);
        await until(`Math.abs(innerWidth - ${host.getContentBounds().width}) <= 1`);
        checkOverlay(host,win);
        win.webContents.setZoomFactor(2);
        await snap("limits-error-zoom");
      }
      await type(1,theme==="light"?"0.24":"0.25");
      await click("Save limits");
      for(let i=0;i<200&&!win.isDestroyed();i++)await wait(50);
      assert.ok(win.isDestroyed(),"limit save closes");
      assert.equal((await summary()).limits.taskCents,theme==="light"?24:25);
      win=undefined;
      if(theme==="light")await open("claude-agent");
    }
    host.destroy();
    await open("claude-agent","dark",true);
    await click("Open Claude chat");
    await until("!!document.querySelector('textarea')");
    assert.equal(await run("window.privateApiSetup.claude({op:'confirm',action:'confirm',nonce:'forged'})"),null);
    await run(`(()=>{const el=document.querySelector('textarea');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(el,'Read notes.txt');el.dispatchEvent(new Event('input',{bubbles:true}));})()`);
    await until(`!!document.querySelector('button[aria-label="Send"]:not([aria-disabled="true"])')`);
    await run(`document.querySelector('button[aria-label="Send"]').click()`);
    await until("document.body.innerText.includes('Allow once')");
    await snap("claude-tool");
    // A simultaneous UI poll can leave a read temporarily busy. Only retry reads.
    const approval = await until("window.privateApiSetup.claude(null)");
    assert.equal(approval.claude.estimatedMicros, approval.claude.lastMeasurement.micros);
    assert.ok(approval.claude.estimatedMicros>0&&approval.claude.reservedCents>0);
    await click("Allow once");
    await until("document.body.innerText.includes('Delivery is planned for Friday.')&&document.body.innerText.includes('Provisional')");
    await snap("claude-desktop");
    win.setSize(410,860);
    await snap("claude-narrow");
    await open("claude-agent","light",true);
    await click("Open Claude chat");
    await until("document.body.innerText.includes('Delivery is planned for Friday.')");
    win.webContents.setZoomFactor(1.5);
    await snap("claude-reopen-zoom");
    console.log("Passed private Claude SDK rehearsal, approval, usage and recovery.");
    for (const provider of ["openai-api", "deepseek-api", "xai-api", "gemini-api"]) {
      await open(provider);
      await type(0, "synthetic-" + provider);
      await type(1, "5.00");
      await type(2, "0.25");
      await until("document.body.innerText.includes('$4.95')");
      assert.equal(await run("document.querySelector('.agent-hero').innerText.includes('No key saved')"),true);
      assert.equal(await run("document.body.innerText.includes('20% budget buffer')"),true);
      if (provider === "openai-api") await snap("openai");
      await click("Save key and limits");
      await until("document.body.innerText.includes('Saved on this computer')");
      assert.equal(await run("document.querySelector('input').value"), "");
      assert.equal(await run("document.body.innerText.includes('synthetic-')"), false);
      console.log("Stored " + provider + " disabled.");
      if (provider === "xai-api" || provider === "deepseek-api") await open(provider, "dark");
      win.setSize(provider === "deepseek-api" ? 390 : 590, 875);
      await click("Open offline chat");
      await until("!!document.querySelector('textarea')");
      assert.equal(await run("!!document.querySelector('input[type=password]')"), false);
      assert.equal(await run("document.querySelectorAll('select')[0].options.length"), 2);
      await run("(()=>{const el=document.querySelector('select');el.selectedIndex=1;el.dispatchEvent(new Event('change',{bubbles:true}))})()");
      await until("document.querySelectorAll('select')[1].options.length===2");
      const message = async (text) => {
        await run(
          "(()=>{const el=document.querySelector('textarea');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(el," +
            JSON.stringify(text) +
            ");el.dispatchEvent(new Event('input',{bubbles:true}));})()",
        );
        await click("Send");
      };
      await message("Suggest a project name.");
      await until("document.body.innerText.includes('First message received')");
      await message("Make it shorter.");
      await until("document.body.innerText.includes('Following up')");
      await until("document.body.innerText.includes('current')");
      // The meter uses the reconciled ledger balance, including outstanding holds exactly once.
      await until(`(async () => {
        const view = await window.privateApiSetup.preview(null);
        const meter = document.querySelector('[aria-label="Budget used and held against stop threshold"]');
        return !!view && !!meter && Number(meter.getAttribute('aria-valuenow')) === Math.min(view.stopCents, view.budgetCents + view.reservedCents)
          && document.body.innerText.includes("$" + ((view.budgetCents + view.reservedCents)/100).toFixed(2) + " counted");
      })()`);
      await snap(provider + "-chat");
      await click("Pause");
      await until("document.body.innerText.includes('Resume')");
      await click("Resume");
      await until("document.body.innerText.includes('Pause')");
      await click("New chat");
      await until("!document.querySelector('[role=log]')");
      console.log("Passed chat and report for " + provider);
      if (provider === "openai-api") {
        await open(provider, "dark");
        win.setSize(590, 900);
        await snap("gpt-setup");
        await click("Open GPT chat");
        await until("document.body.innerText.includes('Rehearsal')");
        assert.equal(await run("!!document.querySelector('input[type=password]')"), false);
        assert.equal(await run("window.privateApiSetup.preview({op:'confirm',action:'confirm',nonce:'forged'})"), null);
        await message("Suggest a name.");
        await until("document.body.innerText.includes('Offline GPT first turn')");
        await until("document.body.innerText.includes('64 in')");
        await message("Make it shorter.");
        await until("document.body.innerText.includes('Offline GPT follow-up')");
        await until("!document.querySelector('textarea').disabled");
        await snap("gpt-supervised");
        win.setSize(420,850);
        await snap("gpt-narrow");
        win.setSize(640,900);
        win.webContents.setZoomFactor(2);
        await snap("gpt-200");
        assert.ok(await run("document.querySelector('.ui-composer-acts').getBoundingClientRect().right <= document.querySelector('.ui-composer').getBoundingClientRect().right"));
        await open(provider);
        await click("Open GPT chat");
        await until("document.body.innerText.includes('Offline GPT follow-up')");
        win.webContents.setZoomFactor(1.25);
        await snap("gpt-reopen-zoom");
        assert.equal(await run("document.querySelectorAll('select')[1].options.length"), 1);
        console.log("Passed GPT desktop rehearsal with saved synthetic key, paid-command isolation, metering and history.");
      }
    }
    await open("deepseek-api", "dark");
    win.setSize(390, 820);
    await until("document.body.innerText.includes('Saved locally')");
    await snap("deepseek-dark");
    await type(2, "0.30");
    await click("Save limits");
    await until("document.body.innerText.includes('Saved on this computer')");
    await open("deepseek-api");
    assert.equal(await run("document.querySelectorAll('input')[2].value"), "0.30");
    await type(0, "synthetic-new-deepseek");
    await type(1, "0.00");
    await type(2, "0.00");
    await click("Replace key and save");
    await until("document.body.innerText.includes('Saved on this computer')");
    await click("Remove key");
    await until("document.body.innerText.includes('Remove this key')");
    await click("Remove key");
    await until("document.body.innerText.includes('Key removed')");
    await open("deepseek-api");
    assert.equal(await run("document.body.innerText.includes('sample budget')"), false);
    await click("Open offline chat");
    await until("!!document.querySelector('textarea')");
    assert.equal(await run("document.querySelector('textarea').disabled"), true);
    assert.equal((await until("window.privateApiSetup.preview(null)")).stopCents, 0);
    await open("xai-api", "dark");
    await snap("grok-dark");
    assert.equal(await run("document.querySelectorAll('input')[2].value"), "0.25");
    await open("gemini-api");
    win.setSize(380, 800);
    await snap("gemini");
    console.log("Passed private desktop setup, reopen, update, rotation and removal.");
    result = 0;
  } catch (e) {
    console.error(e.message);
  } finally {
    win?.destroy();
    // The Electron user profile remains open until exit. Remove the disposable vault now.
    await rm(join(root, "AgentConnector-API-Setup"), { recursive: true, force: true, maxRetries: 5 });
    app.exit(result);
  }
});
