// Called by the disposable Settings capture. No account, billing edit or session launch.
module.exports = async function checkApiRoute({ run, wait, shot, key, prefix, page }) {
  const card = page === "agents" ? "document.querySelector('[aria-label=\"Claude Agent\"]')" : "document.querySelector('[aria-labelledby=api-routes]')";
  if (!(await run("!!" + card))) return; // Also runs against older builds for comparison.
  if(page==="agents")await run("document.querySelector('[data-profile=claude] .agent-details').open=true;void 0");
  const summary = card + ".querySelector('summary')";
  await run(summary + ".focus()");
  key("Space");
  await wait(card + ".querySelector('details[open]')", "open API details with Space");
  const picture = async (name) => {
    await run(card + ".scrollIntoView({block:'center'});void 0");
    await shot(prefix + "-api-" + name);
    if (await run("[" + card + ",document.querySelector('#settings-panel')].some(el=>el.scrollWidth>el.clientWidth+1)")) throw Error(prefix + " API overflow");
  };
  if (page === "agents") await picture("agent");
  else {
    const button = (label) => "[..." + card + ".querySelectorAll('button')].find(b=>b.textContent===" + JSON.stringify(label) + ")";
    const click = async (label) => {
      await wait(button(label) + " && !" + button(label) + ".disabled");
      await run(button(label) + ".click()");
    };
    const see = (label) => wait(card + ".innerText.includes(" + JSON.stringify(label) + ")", label);
    const choose = async (scenario) => {
      const select = card + ".querySelector('select')";
      await run(select + ".value='" + scenario + "';" + select + ".dispatchEvent(new Event('change',{bubbles:true}));void 0");
      await wait("!" + card + ".querySelector('[aria-label=\"Example result\"]')");
    };
    await picture("budget");
    await run(button("Run example") + ".focus()");
    key("Enter");
    await see("Allow a sample edit?");
    await wait("document.activeElement.getAttribute('aria-label')==='Example result'", "result focus");
    await picture("decision");
    key("Tab");
    await wait("document.activeElement===" + button("Allow once"), "Tab to approval");
    key("Space");
    await see("follow-up finished");
    await see("$0.04");
    const comparison = card + ".querySelector('[aria-label=\"Example result\"] details')";
    if (await run("!!" + comparison)) {
      await run(comparison + ".querySelector('summary').click()");
      await see("Budget adjusted automatically");
      const enter = (value) => run(`(() => {
        const field = ${comparison}.querySelector('input');
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(field,${JSON.stringify(value)});
        field.dispatchEvent(new Event('input',{bubbles:true}));
      })()`);
      await enter("0.54");
      await see("Budget adjusted automatically");
      await enter("0.55");
      await see("Spending paused for review");
      await run(comparison+".scrollIntoView({block:'center'});void 0");
      await shot(prefix+"-api-statement");
      if (await run(card+".scrollWidth>"+card+".clientWidth+1")) throw Error(prefix+" statement overflow");
      await enter("0.04");
      await see("Totals match");
    }
    await click("Run example");
    await click("Deny");
    await see("Edit declined");
    await click("Run example");
    await click("Stop example");
    await see("Example stopped");
    await choose("parallel");
    await click("Run example");
    await see("Both requests finished");
    await see("$0.04");
    await choose("missing");
    await click("Run example");
    await see("The retry was blocked");
    await see("outstanding allowance stays reserved");
    await picture("pending");
    await click("Reset");
    await wait(card + ".querySelector('select').value==='approval'");
    console.log(prefix + " API budget, approvals, cancellation and outstanding usage passed.");
  }
  await run(card + ".querySelector('details').open=false; document.querySelector('#settings-panel').scrollTop=0; void 0");
};
