// F05 and the Settings part of F08. The preview engine never receives a billing write. Intercept just this
// route in the private renderer to control timing, refusals, external revisions and desktop authority.
const assert = require("node:assert/strict");

function install() {
  const original = window.fetch;
  const provider = (id) => ({
    id, name: id, override: null, notes: [], providerManaged: true, strict: [], monitored: [],
    charged: 0, reserved: 0, pending: 0, blocked: false, usage: [],
  });
  const view = {
    revision: 7, month: "2026-12", editable: true,
    rule: { mode: "subscription", monthlyCents: 0, taskCents: 0, stopPercent: 80, sources: [] },
    providers: [{ ...provider("alpha"), pending: 2, usage: [{ name: "Previous reading", usedPercent: 93 }] }, provider("beta")],
  };
  const fixture = window.billingFixture = { view, writes: [], restore: () => { window.fetch = original; delete window.billingFixture; } };
  window.fetch = async (url, options) => {
    if (url !== "/api/v1/billing") return original(url, options);
    if (options?.method === "POST") {
      const change = JSON.parse(options.body);
      fixture.writes.push(change);
      if (fixture.hold) await new Promise((resolve) => { fixture.complete = resolve; });
      if (fixture.refuse || change.revision !== view.revision) return Response.json({ error: "Synthetic refusal" }, { status: 409 });
      if (change.provider === null) view.rule = change.rule;
      else view.providers.find((p) => p.id === change.provider).override = change.rule;
      view.revision++;
    }
    return Response.json(view);
  };
}

module.exports = async function checkBilling({ w, key, wait, run, open, refresh, shot, sleep, theme, label }) {
  const node = (selector) => `document.querySelector('${selector}')`;
  const button = (root, text) => `[...document.querySelectorAll('${root} button')].find(b => b.innerText.trim() === '${text}')`;
  const click = (what) => run(`${what}.click(); void 0`);
  const check = async (code, reason) => assert.ok(await run(`Boolean(${code})`), `${theme} billing: ${reason}`);
  const tab = (name) => node("#settings-tab-" + name);
  const selected = (name) => `document.querySelector(".modal.settings").dataset.section === "${name}"`;
  const dialog = node(".billing-page dialog[open]");
  const action = (name) => button(".billing-page dialog[open]", name);
  const defaults = node("#billing-defaults");
  const only = node("#billing-defaults [name=billing-mode]");
  const prompt = async () => {
    await wait(`${dialog} && document.activeElement === ${action("Stay")}`, "Stay focused on the leave question");
    await check(selected("billing"), "the selected tab moved before a decision");
  };
  const stay = async () => {
    await click(action("Stay"));
    await wait(`!${dialog} && document.activeElement === ${only}`, "focus back at the unsaved mode");
  };
  // The real, synthetic engine read left a monitored draft without risk acceptance. It cannot be saved on exit.
  await run(`${only}.focus()`);
  await click(tab("knowledge"));
  await prompt();
  await check(`${action("Save")}.disabled`, "a leave action could bypass consent");
  key("Escape");
  await wait(`!${dialog} && document.activeElement === ${only}`, "Escape cancelled only the nested decision");
  await click(button("#billing-defaults", "Discard"));
  await wait(`${only}.value==="subscription" && !${button("#billing-defaults", "Save defaults")}`, "effective defaults restored");

  await run(`(${install.toString()})()`);
  const writes = () => run("billingFixture.writes");
  try {
    await refresh("billing");
    await wait(`${node("#billing-provider-alpha")}`, "synthetic provider rules");
    await check(`${node(".spending-totals")}.textContent.includes("Pending settlements2") && ${node(".billing-page")}.textContent.includes("earlier months")`, "pending settlements can carry over");
    await check(`!${node(".billing-page")}.textContent.includes("93%")`, "billing must not repeat allowance snapshots with unknown freshness");
    const list = node(".management-rail");
    for (const width of [1320, 720, 600, 390, 320]) {
      w.setContentSize(width, 840);
      await wait(`innerWidth === ${width} && Boolean(${list}.offsetWidth) === ${width>780}`, "responsive navigation at "+width);
      await check(`${list}.querySelectorAll('[aria-current="page"]').length === 1`, "one active page after resize");
      await run(`${only}.focus(); ${only}.value="strict"; ${only}.dispatchEvent(new Event("change",{bubbles:true}))`);
      await wait(`${defaults}.innerText.includes("Unsaved") && ${only}.value==="strict"`, "staged change");
      await check(`${defaults}.querySelector(".ui-row-help").innerText.includes("Subscription Only")`, "effective policy was replaced by draft");
      await check(`${defaults}.scrollWidth <= ${defaults}.clientWidth + 1`, "billing editor overflow at " + width);
      key("Escape");
      await prompt();
      if (width === 600) await shot(`${label}-${theme}-billing-leave`);
      await stay();
      await check(`${only}.value==="strict"`, "Stay lost an edit");
      await click(tab("capabilities"));
      await prompt();
      await click(action("Discard"));
      await wait(`${selected("capabilities")} && document.activeElement === ${width>780?tab("capabilities"):node(".settings-menu")}`, "Discard followed the pending page");
      await open("billing");
      await wait(`${selected("billing")} && ${only}?.value==="subscription"`, "return to saved rule");
      assert.deepEqual(await writes(), [], "leaving or refreshing wrote a billing setting");
    }
    w.setContentSize(1100, 860);
    await wait(`${list}.offsetWidth`);
    await run(`${tab("usage")}.focus()`);
    key("End");
    await wait(`document.activeElement === ${tab("general")} && ${selected("billing")}`, "End moves focus to Settings without leaving the editor");
    key("Home");
    await wait(`document.activeElement === ${list}.querySelector("button") && ${selected("billing")}`, "Home moves focus to Workbench");
    await run(`${only}.focus(); ${only}.value="strict"; ${only}.dispatchEvent(new Event("change",{bubbles:true}))`);
    for (const close of [
      () => key("Escape"),
      () => click(node('.manage-header [aria-label="Close settings"]')),
      () => run("document.querySelector('.modal-backdrop').dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}))"),
    ]) {
      await close();
      await prompt();
      await stay();
    }
    const amount = node("#billing-defaults input[inputmode=decimal]");
    const fill = (value) => run(`(() => {
      const field = ${amount};
      field.focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(field, ${JSON.stringify(value)});
      field.dispatchEvent(new Event("input", {bubbles:true}));
    })()`);
    await fill("1.");
    await check(`${button("#billing-defaults","Save defaults")}.disabled`, "partial amount could be saved in the editor");
    await click(tab("capabilities"));
    await prompt();
    await check(`${action("Save")}.disabled`, "partial amount could be saved on exit");
    await click(action("Stay"));
    await wait(`document.activeElement === ${amount} && ${amount}.value === "1."`, "exact typed amount preserved");
    await fill("0.00");
    key("Enter");
    await sleep(100);
    await check("billingFixture.writes.length === 0", "an amount field submitted a policy implicitly");

    // Two scopes are dirty. Discard resolves just the named scope. Stay at the next question cancels the move.
    const beta = node("#billing-provider-beta");
    await run(`${only}.focus(); ${beta}.closest("details").open = true;`);
    await run(`${beta}.querySelector("select").value="subscription"; ${beta}.querySelector("select").dispatchEvent(new Event("change",{bubbles:true}));void 0`);
    await click(tab("capabilities"));
    await prompt();
    await check(`${dialog}.innerText.includes("beta") && ${dialog}.innerText.includes("2 unsaved rules")`, "missing second scope");
    await click(action("Discard"));
    await wait(`${dialog}?.innerText.includes("Global defaults") && ${node("#billing-provider-beta select")}.value==="inherit"`, "one scope discarded");
    await stay();
    await check(`${only}.value==="strict" && billingFixture.writes.length === 0`, "Discard affected both scopes");

    // Stage two independent editors. Saving the provider must not lose or silently rebase the global draft.
    const mode = (root, value) => run(`(() => {
      const select = ${node(root+" select")};
      select.value = "${value}"; select.dispatchEvent(new Event("change", { bubbles: true }));
    })()`);
    const accepted = node("#billing-defaults [name=accept]");
    await mode("#billing-defaults", "monitored");
    await click(accepted);
    await click(node("#billing-defaults .billing-fields input[type=checkbox]"));
    await check(`!${accepted}.checked`, "a new paid source reused risk acceptance");
    await click(accepted);
    const alpha = "#billing-provider-alpha";
    await run(`${node(alpha)}.closest("details").open = true`);
    await mode(alpha, "provider");
    await check(`!${node(alpha + " [name=accept]")}.checked`, "a different scope inherited consent");
    await click(node(alpha + " [name=accept]"));
    await run("billingFixture.removed = billingFixture.view.providers.shift(); void 0");
    await refresh("billing");
    await check(`${node(alpha)}.innerText.includes("alpha is unavailable") && ${button(alpha,"Save alpha")}.disabled`, "missing provider draft lost or reassigned");
    await run("billingFixture.view.providers.unshift(billingFixture.removed); void 0");
    await refresh("billing");
    await run(`${node(alpha)}.closest("details").open = true`);
    await click(button(alpha,"Keep draft"));
    await check(`!${node(alpha + " [name=accept]")}.checked && ${button(alpha,"Save alpha")}.disabled`, "returning provider reused consent");
    await click(node(alpha + " [name=accept]"));
    await click(button(alpha, "Save alpha"));
    const keep = button("#billing-defaults", "Keep draft");
    await wait(`${keep} && !${accepted}.checked && !${button(alpha,"Save alpha")}`, "second draft held for review");
    assert.deepEqual(await writes(), [{
      revision: 7, provider: "alpha", acceptProviderBilling: true,
      rule: { mode: "provider", monthlyCents: 0, taskCents: 0, stopPercent: 80, sources: [] },
    }]);
    await click(keep);
    await click(accepted);
    await run('billingFixture.view.revision++; billingFixture.view.rule.mode = "strict"; void 0');
    await refresh("billing");
    await check(`${keep} && !${accepted}.checked && ${defaults}.querySelector(".ui-row-help").innerText.includes("Strict Budget")`, "external rule not visible");
    await check(`${button("#billing-defaults","Save defaults")}.disabled && ${node("#billing-defaults select")}.value === "monitored"`, "stale draft could write");
    await run(`${keep}.scrollIntoView({block:"center"})`);
    await shot(`${label}-${theme}-billing-concurrent`);
    await click(keep);
    await click(accepted);
    await run("billingFixture.refuse = true; void 0");
    await click(tab("capabilities"));
    await prompt();
    await click(action("Save"));
    await wait(`!${dialog} && ${defaults}?.innerText.includes("Synthetic refusal")`, "refused Save stayed in the editor");
    await check(`${selected("billing")} && ${defaults}.innerText.includes("Unsaved")`, "failed Save discarded the draft");
    await run("billingFixture.refuse = false; billingFixture.hold = true; void 0");
    if (!await run(`${accepted}.checked`)) await click(accepted);
    await click(tab("capabilities"));
    await prompt();
    await click(action("Save"));
    await wait(`billingFixture.complete && ${action("Save")}.ariaBusy === "true"`, "pending Save keeps the question busy");
    await click(action("Save"));
    await check(`${selected("billing")} && ${action("Discard")}.disabled`, "navigation or discard raced a pending save");
    const expected = {
      revision: 9, provider: null, acceptOvershoot: true,
      rule: { mode: "monitored", monthlyCents: 0, taskCents: 0, stopPercent: 80, sources: ["credits"] },
    };
    assert.deepEqual((await writes()).slice(1), [expected, expected], "one refused and one pending write, both explicitly confirmed");
    await run("billingFixture.complete()");
    await wait(`${selected("capabilities")} && document.activeElement === ${tab("capabilities")}`, "confirmed Save followed the intended destination");
    await run("billingFixture.view.editable = false; void 0");
    await open("billing");
    await wait(`${only}?.disabled`, "read-only view");
    await check(`!${node(".billing-editor :is(input,select,button):enabled")}`, "a read-only control could still change policy");
    assert.equal((await writes()).length, 3);
    console.log(`${theme}: Billing navigation, revision and consent checks passed at 1320/720/600/390/320. Three synthetic POSTs, none reached the engine.`);
  } finally {
    await run("billingFixture.restore()");
  }
};
