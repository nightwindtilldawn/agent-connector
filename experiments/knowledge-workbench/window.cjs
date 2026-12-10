const { app, BrowserWindow } = require("electron");

app.setPath("userData", process.env.KNOWLEDGE_PREVIEW_PROFILE);
app
  .whenReady()
  .then(async () => {
    const w = new BrowserWindow({ show: false, width: 1080, height: 800, webPreferences: { backgroundThrottling: false } });
    await w.loadURL(process.env.KNOWLEDGE_PREVIEW_URL);
    const run = (code) => w.webContents.executeJavaScript(code);
    const wait = async (code) => {
      for (let i = 0; i < 60; i++) {
        if (await run("Boolean(" + code + ")")) return;
        await new Promise((r) => setTimeout(r, 80));
      }
      throw Error(
        "UI check timed out: " + code + " " + (await run("Array.from(document.querySelectorAll('#settings-panel button'),e=>e.textContent).join(',')")),
      );
    };
    const button = (name) => `Array.from(document.querySelectorAll('button')).find(e=>e.textContent.trim()===${JSON.stringify(name)})`;
    async function click(query) {
      await wait(query + " && !(" + query + ").disabled");
      await run("(" + query + ").click()");
    }
    const input = async (selector, value, type = "HTMLTextAreaElement") =>
      run(
        `(()=>{const el=document.querySelector(${JSON.stringify(selector)});Object.getOwnPropertyDescriptor(${type}.prototype,'value').set.call(el,${JSON.stringify(value)});el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}))})()`,
      );
    await click("document.querySelector('[aria-label=Settings]')");
    await click("document.querySelector('#settings-tab-knowledge')");
    await wait("document.querySelector('#settings-panel select')?.options.length===2");
    await run(
      "const box=document.querySelector('#settings-panel select');box.value=box.options[1].value;box.dispatchEvent(new Event('change',{bubbles:true}));void 0;",
    );
    await click(button("Enroll project"));
    await wait("!!document.querySelector('.owner-records textarea')");
    // Inspect the new control in each theme using the product's actual CSS and native color resolution.
    const themed = await run(`(() => {
      const root = document.documentElement, original = root.getAttribute('data-theme');
      const input = document.querySelector('.evidence-search input');
      try {
        return ['light','dark','system'].map(theme => {
          if (theme==='system') root.removeAttribute('data-theme'); else root.setAttribute('data-theme',theme);
          const css = getComputedStyle(input);
          const probe = document.createElement('span');
          probe.style.cssText = 'color:var(--color-fg-primary);background:var(--color-bg-surface)';
          input.parentElement.append(probe);
          const expected = getComputedStyle(probe);
          const mismatch = css.color !== expected.color || css.backgroundColor !== expected.backgroundColor;
          const diagnostic = mismatch ? [theme,css.color,css.backgroundColor,expected.color,expected.backgroundColor] : null;
          probe.remove();
          return diagnostic;
        });
      } finally { if (original===null) root.removeAttribute('data-theme'); else root.setAttribute('data-theme',original); }
    })()`);
    if (themed.some(Boolean)) throw Error("Evidence search theme mismatch: " + JSON.stringify(themed));
    await input(".owner-records textarea", "Synthetic control observation");
    await click(button("Save submission"));
    await wait("document.querySelector('.owner-records select')?.options.length===2");
    await input(".evidence-search input", "CONTROL", "HTMLInputElement");
    await click(button("Search"));
    await wait("document.querySelector('.evidence-search summary')?.textContent==='Synthetic control observation'");
    await click("document.querySelector('.evidence-search summary')");
    await wait("document.querySelector('.evidence-search details[open] code')?.textContent.length===36");
    await run(
      "const records=document.querySelector('.owner-records select');records.value=records.options[1].value;records.dispatchEvent(new Event('change',{bubbles:true}));",
    );
    await input(".owner-records textarea", "Revised synthetic observation");
    await input(".owner-records input", "Synthetic criterion changed", "HTMLInputElement");
    await run(`const realFetch = window.fetch.bind(window);
      window.failedRead = "/api/v1/knowledge/records";
      window.fetch = (url, options) => window.failedRead && String(url).startsWith(window.failedRead) && !options?.method
        ? Promise.resolve(new Response("", {status:503})) : realFetch(url, options);
      void 0;`);
    await wait("document.querySelector('.owner-records [role=alert]') && (" + button("Apply correction") + ").disabled");
    await wait("document.querySelector('.owner-records textarea').value === 'Revised synthetic observation' && document.querySelector('.owner-records input').value === 'Synthetic criterion changed'");
    await run("window.failedRead = ''; (" + button("Refresh latest") + ").click()");
    await wait("!(" + button("Apply correction") + ").disabled");
    await run("window.failedRead = '/api/v1/knowledge/enrollment'");
    await wait("document.querySelector('.owner-records')?.closest('[hidden]')");
    await run("window.failedRead = ''");
    await wait("document.querySelector('.owner-records') && !document.querySelector('.owner-records').closest('[hidden]')");
    await wait("document.querySelector('.owner-records textarea').value === 'Revised synthetic observation' && document.querySelector('.owner-records input').value === 'Synthetic criterion changed'");
    await run("window.fetch = realFetch; void 0;");
    await click(button("Apply correction"));
    await wait("document.querySelector('.evidence-search [role=status]')?.textContent.includes('No current excerpts found')");
    await input(".evidence-search input", "Revised", "HTMLInputElement");
    await click(button("Search"));
    await wait("document.querySelector('.evidence-search summary')?.textContent==='Revised synthetic observation'");
    await wait("document.querySelector('.owner-records select')?.options[1]?.text==='Revised synthetic observation'");
    await run("const refreshedRecords=document.querySelector('.owner-records select');refreshedRecords.value=refreshedRecords.options[1].value;refreshedRecords.dispatchEvent(new Event('change',{bubbles:true}));");
    await wait("document.querySelector('.owner-records summary')?.textContent.includes('2 shown')");
    if (process.env.KNOWLEDGE_PILOT_PREVIEW === "true") {
      await click(button("Trust this Claude configuration"));
      await click(button("Create Task evidence collection"));
      const check = "document.querySelector('.claude-task input[type=checkbox]')";
      await click(check);
      await click(button("Share selected"));
      await wait("document.querySelector('.claude-task fieldset')?.textContent.includes('· Shared')");
      // Selecting a record copies the listed row. Reselect until the list has refreshed after sharing.
      const sharedNote = "document.querySelector('.owner-records')?.textContent.includes('Authorized tasks can read the corrected text')";
      for (let attempt = 0; !(await run("Boolean(" + sharedNote + ")")); attempt++) {
        if (attempt === 40) throw Error("UI check timed out: " + sharedNote);
        await run("(()=>{const editorRecord=document.querySelector('.owner-records select'); editorRecord.selectedIndex=0; editorRecord.dispatchEvent(new Event('change',{bubbles:true}));})()");
        await run("(()=>{const picker=Array.from(document.querySelectorAll('.owner-records select')).find(s=>s.options[0].text==='New submission'); picker.selectedIndex=1; picker.dispatchEvent(new Event('change',{bubbles:true}));})()");
        await new Promise((r) => setTimeout(r, 250));
      }
      await input(".claude-task textarea", "Synthetic memory task");
      const observations = process.env.KNOWLEDGE_OBSERVATIONS_PREVIEW === "true";
      const allow = "Array.from(document.querySelectorAll('.claude-task label')).find(l=>l.textContent.includes('Allow unverified observations'))?.querySelector('input')";
      if (observations) {
        await click(allow);
        await wait(allow + ".checked");
      } else if (await run("!!(" + allow + ")")) throw Error("A read-only engine offered observations.");
      await click(button("Authorize and run this task"));
      const answer = "document.querySelector('[aria-label=\"Claude task result\"]')?.textContent";
      await wait(answer + "===" + JSON.stringify(observations ? "Synthetic observation filed." : "Synthetic workbench task finished."));
      if (observations) {
        // The opt-in covered that task only.
        await wait("!(" + allow + ").checked");
        const summary = "document.querySelector('.agent-observations summary')?.textContent";
        await wait(summary + "?.includes('“Revised”') && " + summary + ".includes('Unverified')");
        await click("document.querySelector('.agent-observations summary')");
        await click(button("Dismiss"));
        await wait(summary + "?.includes('Dismissed')");
        // A second task without a new opt-in gets no proposal authority and files nothing.
        await click(button("Authorize and run this task"));
        await wait(answer + "==='Synthetic task had no observation authority.'");
        await wait("document.querySelectorAll('.agent-observations details').length===1 && " + summary + ".includes('Dismissed')");
      } else if (await run("!!document.querySelector('.agent-observations')")) throw Error("Observations appeared without an opted-in task.");
      await click(button("Withdraw Claude trust"));
      await wait(button("Trust this Claude configuration"));
    } else if (await run("!!document.querySelector('.claude-task')")) throw Error("Disabled engine exposed Claude authorization controls.");
    await click(button("Withdraw enrollment"));
    await click(button("Cancel"));
    await wait("!!document.querySelector('.owner-records')");
    await click(button("Withdraw enrollment"));
    await click(button("Withdraw access"));
    await wait("!document.querySelector('.owner-records')");
    await wait("!document.querySelector('.evidence-search')");
    await wait("!document.querySelector('.agent-observations')");
    await click(button("Delete retained revisions"));
    await click(button("Delete retained text"));
    await wait("!Array.from(document.querySelectorAll('button')).some(b=>b.textContent==='Delete retained revisions')");
    console.log("Electron workbench passed enrollment, submission, scoped search, evidence preview, themes, correction, history, withdrawal and deletion.");
  })
  .then(
    () => app.exit(0),
    (e) => {
      console.error(e);
      app.exit(1);
    },
  );
