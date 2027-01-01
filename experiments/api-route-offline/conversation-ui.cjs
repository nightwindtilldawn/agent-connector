const { writeFileSync } = require("node:fs");
module.exports = async ({ win, run, until, click, button, wait, providerLinks }) => {
  const box = "document.querySelector('[aria-label=\"Message Claude Agent\"]')";
  const send = "document.querySelector('[aria-label=\"Send\"]')";
  const has = (text) => "document.body.innerText.includes(" + JSON.stringify(text) + ")";
  const snap = async (name) => {
    await wait(450);
    writeFileSync("dist/claude-offline/" + name + ".png", (await win.webContents.capturePage()).toPNG());
  };
  const prompt = async (text) => {
    await until(box, "composer");
    await run(
      "(()=>{const t=" +
        box +
        ";Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(t," +
        JSON.stringify(text) +
        ");t.dispatchEvent(new Event('input',{bubbles:true}))})()",
    );
    await until(send + "?.getAttribute('aria-disabled') !== 'true' && " + box + ".value === " + JSON.stringify(text), "ready to send");
    await click(send, "Send");
  };
  const press = async (label) => {
    await until(button(label) + " && " + button(label) + ".getAttribute('aria-disabled') !== 'true'", label);
    await click(button(label), label);
  };
  await until(box, "conversation");
  await run("document.documentElement.setAttribute('data-theme','light');void 0");
  await snap("welcome");
  const selector = (css) => "document.querySelector(" + JSON.stringify(css) + ")";
  await press("Workspace");
  const nav = selector('[aria-label="Open navigation"]');
  const launch = selector('[aria-label="New session"]');
  await until(nav + " || " + launch, "workspace");
  if (!(await run("Boolean(" + launch + ")"))) await click(nav, "Open navigation");
  await click(selector("[data-claude-rail] button"), "rail");
  await until(box, "conversation via rail");
  await press("Workspace");
  await until(nav + " || " + launch, "workspace");
  if (!(await run("Boolean(" + launch + ")"))) await click(nav, "Open navigation");
  await click(launch, "New session");
  await press("Open Claude Agent");
  await until(box, "conversation via New session");
  await click(selector('[aria-label="Settings"]'), "Settings");
  if (process.platform === "win32") {
    const pressSetup = async (id, agent = false) => {
      const el = selector("#api-" + id + (agent ? "-agent" : "")) + ".closest('.ui-row').querySelector('button')";
      await until(selector("#api-" + id + (agent ? "-agent" : "")), id);
      await run(el + ".scrollIntoView({block:'center'})");
      await click(el, id);
      await wait(150);
      if (providerLinks.shift() !== id) throw Error("Incorrect API provider.");
    };
    await click(selector("#settings-tab-billing"), "Usage and Billing");
    for (const id of ["openai-api", "deepseek-api", "xai-api", "gemini-api"]) await pressSetup(id);
    await run(selector("#private-api-setup") + ".scrollIntoView({block:'center'})");
    await snap("api-accounts");
    await click(selector("#settings-tab-agents"), "Agents");
    for (const [agent, id] of [
      ["codex", "openai-api"],
      ["deepseek", "deepseek-api"],
      ["grok", "xai-api"],
    ]) {
      await click(selector('[data-agent="' + agent + '"]'), agent);
      await pressSetup(id, true);
    }
    await snap("api-grok");
    if (await run("Boolean(document.querySelector('input[type=password]'))")) throw Error("Unexpected secret field in workbench.");
  }
  await click(selector("#settings-tab-agents"), "Agents");
  await click(selector('[data-agent="claude-agent"]'), "Claude Agent card");
  await until(has("Offline account"), "settings");
  await snap("conversation-settings");
  await press("Open conversation");
  await until("!" + selector("dialog[open]") + " && " + box, "conversation via settings");
  await prompt("Format the plan.");
  await until(has("Provisional"), "cost");
  await until("document.querySelector('.claude-exchange table')", "table");
  await until("document.querySelector('.claude-exchange math')", "formula");
  await snap("formatted");
  await prompt("Long reply");
  await press("Continue");
  await until(has("completes the example"), "continuation");
  await prompt("Read notes.txt");
  await until(button("Allow once"), "request for approval");
  await snap("tool");
  await press("Allow once");
  await until(has("Delivery is planned"), "read");
  await press("New conversation");
  await until("!document.querySelector('.claude-exchange')", "new chat");
  await run("document.documentElement.setAttribute('data-theme','dark');void 0");
  win.setSize(580, 800);
  await wait(300);
  await prompt("Format the plan.");
  await until(has("Provisional"), "narrow receipt");
  await snap("narrow");
  await press("Project & budget");
  await until(has("Included credits"), "budget panel");
  await until(has("current · Through ") + " && " + has("$0.04"), "simulated credit report");
  await snap("budget");
  console.log("Offline conversation UI passed.");
};
