const { app, BrowserWindow } = require("electron");
const { existsSync, readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");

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
    const memory = process.env.KNOWLEDGE_SESSION_PREVIEW;
    if (memory) {
      const waitFile = async name => {
        for (let i = 0; i < 60; i++) {
          if (existsSync(join(memory,name))) return;
          await new Promise(r => setTimeout(r,80));
        }
        throw Error("No session fixture signal for "+name);
      };
      const save=button("Save policy");
      const policy = selector => "document.querySelector('.memory-policy "+selector+"')";
      const manual=policy("input[value=manual]");
      const project=policy("input[value=project]");
      await wait(project+"?.checked");
      await wait("!Array.from(document.querySelectorAll('.memory-policy input[type=checkbox]')).some(e=>e.checked)");
      await click(manual);
      await click(save);
      await wait("document.querySelector('.session-memory [role=status]')?.textContent==='Policy saved.'");
      writeFileSync(join(memory,"manual-policy"),"",{flag:"wx"});
      await waitFile("display-code");
      const code = readFileSync(join(memory,"display-code"),"utf8").replaceAll("-","").toUpperCase();
      const field = ".session-code input[type=text]";
      await wait("document.querySelector('.session-code input[type=text]')?.disabled===false");
      // A whole code is looked up by itself. Part of one asks nothing, and a wrong one stays to be corrected.
      await run(`(() => {
        const send = window.fetch.bind(window);
        window.lookups = 0;
        window.fetch = (url, options) => {
          if (String(url)==='/api/v1/knowledge/session-memory' && JSON.parse(options.body).action==='inspect') {
            window.lookups++;
            window.ownerHeaders = options.headers;
          }
          return send(url, options);
        };
      })()`);
      const lookups = async count => {
        const seen = await run("window.lookups");
        if (seen !== count) throw Error("Expected " + count + " code lookups, saw " + seen);
      };
      for (const part of ["ab", "0000-0000-000"]) await input(field, part, "HTMLInputElement");
      await wait("!document.querySelector('.session-pair') && !document.querySelector('.session-code input').hasAttribute('aria-invalid')");
      await lookups(0);
      await input(field, "0000-0000-0000", "HTMLInputElement");
      await wait("document.querySelector('.session-code input[aria-invalid=true]')?.value==='0000-0000-0000' && document.querySelector('.session-code .ui-field-message')");
      await input(field, "zzzz-zzzz-zzzz", "HTMLInputElement");
      await wait("document.querySelector('.session-code .ui-field-message')?.textContent.includes('0–9 and a–f')");
      await lookups(1);
      await input(field, code.slice(0,4)+"-"+code.slice(4,8)+" "+code.slice(8), "HTMLInputElement");
      await wait("document.querySelector('.session-pair')?.textContent.includes('synthetic-project')");
      await lookups(2);
      await wait("document.querySelector('.session-pair')?.textContent.includes('client routing')");
      await wait("document.querySelector('.session-memory').scrollWidth<=document.querySelector('.session-memory').clientWidth+1");
      const options = "document.querySelectorAll('.session-pair input[type=checkbox]')";
      await wait(options+".length===3 && !Array.from("+options+").some(e=>e.checked)");
      const allow = button("Allow selected access");
      await wait(allow+".disabled");
      await click(options+"[1]");
      await wait(allow+".disabled");
      await wait("document.querySelector('.session-pair')?.textContent.includes('Request expires by')");
      // The request runs out while the owner reads it. Its timer is caught and fired here, not waited for.
      // The focus goes back to the code field only if the review had it. The field is described with and without an error.
      const described = text => "(document.querySelector('"+field+"').getAttribute('aria-describedby')??'').split(' ').map(id=>document.getElementById(id)?.textContent??'missing').join(' | ')"+(text ? ".includes("+JSON.stringify(text)+")" : "");
      await run(`(() => {
        const wait = window.setTimeout.bind(window);
        window.setTimeout = (call, ms, ...rest) => {
          if (ms > 120000 && ms <= 300000) window.expireNow = call;
          return wait(call, ms, ...rest);
        };
      })()`);
      for (const inside of [true, false]) {
        await click(button("Cancel"));
        await wait("document.activeElement===document.querySelector('"+field+"') && !document.querySelector('"+field+"').hasAttribute('aria-invalid')");
        const plain = await run(described());
        if (!plain.includes("project_memory_request") || !plain.includes("five minutes") || plain.includes("missing")) throw Error("The code field's instructions are not linked: " + plain);
        await run("window.expireNow=undefined;void 0");
        await input(field, code, "HTMLInputElement");
        await wait("document.activeElement===document.querySelector('.session-pair') && window.expireNow");
        const elsewhere = button("Edit policy");
        await run(inside ? "document.querySelector('.session-pair input').focus()" : "("+elsewhere+").focus()");
        await run("window.expireNow();void 0");
        await wait("!document.querySelector('.session-pair') && document.querySelector('"+field+"[aria-invalid=true]')");
        await wait("document.activeElement===" + (inside ? "document.querySelector('"+field+"')" : elsewhere));
        await wait(described("The request expired") + " && " + described("project_memory_request") + " && !" + described("missing"));
        await input(field, code, "HTMLInputElement");
        await wait("document.querySelector('.session-pair')");
      }
      await click("document.querySelectorAll('.session-pair input[type=checkbox]')[1]");
      // Simulate a transient enrollment outage during consent. A restored
      // enrollment must not reuse a partially confirmed request.
      await run(`const uiFetch = window.fetch.bind(window);
        window.outage = true;
        window.fetch = async (url, options) => {
          const answer = await uiFetch(url, options);
          if (String(url)==='/api/v1/knowledge/enrollment' && window.outage) {
            const view = await answer.json();
            view.active.available = false;
            return Response.json(view);
          }
          return answer;
        }; void 0;`);
      await wait("document.querySelector('.session-memory')?.textContent.includes('project is unavailable') && !document.querySelector('.session-pair')");
      await run("window.outage=false;window.fetch=uiFetch;void 0;");
      await wait("document.querySelector('.session-code input[type=text]')?.disabled===false");
      await input(field, code, "HTMLInputElement");
      await wait("document.querySelector('.session-pair')");
      await wait("document.activeElement===document.querySelector('.session-pair')");
      await wait(options+".length===3 && !Array.from("+options+").some(e=>e.checked)");
      await wait("document.querySelector('.session-pair').innerText.includes('stays with this project when the shell changes folders')");
      await click(options+"[1]");
      await click(options+"[2]");
      // Retain the actual grant result, but simulate a failed records page
      // accompanying that response. Subsequent lists use a stale cursor.
      await run(`window.fetch = async (url, options) => {
        if (String(url)!=='/api/v1/knowledge/session-memory') return uiFetch(url, options);
        const body = JSON.parse(options.body);
        if (body.action==='list') {
          body.before=crypto.randomUUID();
          return uiFetch(url, {...options,body:JSON.stringify(body)});
        }
        const response=await uiFetch(url, options);
        if (!response.ok || body.action!=='allow') return response;
        return Response.json({...await response.json(), recordsUnavailable:true, rows:[], next:null});
      };void 0;`);
      await click(allow);
      await wait("document.querySelector('.session-memory')?.textContent.includes('Contribute only')");
      await wait("document.querySelector('.session-memory')?.textContent.includes('Expires if idle until')");
      await wait("document.querySelector('.session-memory [role=status]')?.textContent==='Access granted.'");
      await wait("document.querySelector('.session-memory [role=alert]')?.textContent.includes('could not be listed')");
      await wait("!("+button("Revoke access")+").disabled && !document.querySelector('.session-memory [aria-labelledby=memory-records] details')");
      await run("window.fetch=uiFetch;void 0;");
      writeFileSync(join(memory,"approved"),"",{flag:"wx"});
      await wait("document.querySelector('.session-memory [aria-labelledby=memory-records] summary')?.textContent.includes('Unverified')");
      await click("document.querySelector('.session-memory [aria-labelledby=memory-records] summary')");
      await wait("document.querySelector('.session-memory [aria-labelledby=memory-records] details')?.textContent.includes('Synthetic test evidence')");
      writeFileSync(join(memory,"disconnect"),"",{flag:"wx"});
      await wait("document.querySelector('.session-memory')?.textContent.includes('project is unavailable') && !document.querySelector('.session-memory [aria-labelledby=memory-records] details,.session-code')");
      await click(button("Revoke access"));
      await wait("document.querySelector('.session-memory')?.textContent.includes('No sessions have access')");
      await wait("document.querySelector('.session-memory [role=status]')?.textContent==='Access revoked.'");
      writeFileSync(join(memory,"revoked"),"",{flag:"wx"});
      await waitFile("checked");
      await click("document.querySelector('.session-memory [aria-labelledby=memory-records] summary')");
      await click(button("Remove contribution"));
      await click(button("Delete contribution"));
      await wait("!document.querySelector('.session-memory [aria-labelledby=memory-records] details')");
      await click(button("Edit policy"));
      await wait(manual+"?.checked");
      await click(project);
      const codexRead=policy('input[aria-label="Codex Read"]');
      const claudeWrite=policy('input[aria-label="Claude Code Contribute"]');
      const consent=policy('input[type=checkbox]:not([aria-label])');
      await click(codexRead);
      await wait(save+".disabled");
      // What saving leads to is in the form itself, not only behind the mark beside the title.
      await wait("['through reconnects and restarts','visible to current and future project readers'].every(text=>document.querySelector('.memory-policy').innerText.includes(text))");
      await wait("document.querySelector('.memory-policy').textContent.includes('future eligible local session')");
      await click(consent);
      await click(claudeWrite);
      await wait("!"+consent+".checked && "+save+".disabled");
      await click(consent);
      await wait("document.querySelector('.memory-policy').scrollWidth<=document.querySelector('.memory-policy').clientWidth+1");
      await click(save);
      await wait("!document.querySelector('.session-code') && document.querySelector('.session-memory').textContent.includes('Claude Code · Contribute only')");
      writeFileSync(join(memory,"project-policy"),"",{flag:"wx"});
      await waitFile("blocked");
      await click("document.querySelector('.memory-exclusions summary')");
      await click(button("Remove exclusion"));
      await click(button("Allow inheritance"));
      await wait("document.querySelector('.session-memory [role=status]')?.textContent==='Session exclusion removed.'");
      writeFileSync(join(memory,"restored"),"",{flag:"wx"});
      await wait("document.querySelector('.session-grant')?.textContent.includes('Read only · Inherited from project')");
      await click(button("Revoke access"));
      await wait("document.querySelector('.memory-exclusions .ui-disclosure-row-meta')?.textContent==='1' && !document.querySelector('.session-grant')");
      writeFileSync(join(memory,"excluded"),"",{flag:"wx"});
      await waitFile("finished");
      await click("document.querySelector('.memory-history summary')");
      await wait("['Saved Project Trusted mode','Excluded session','Inherited access','Removed exclusion'].every(event=>document.querySelector('.memory-history').textContent.includes(event))");
      await click(button("Edit policy"));
      await click(codexRead);
      await click(consent);
      await wait("!"+save+".disabled");
      await click("document.querySelector('.memory-exclusions summary')");
      const offline = await run("crypto.randomUUID()");
      await wait(button("Exclude session")+".disabled");
      await input(".memory-exclusions select","claude","HTMLSelectElement");
      await input(".memory-exclusions input",offline,"HTMLInputElement");
      await click(button("Exclude session"));
      await wait("document.querySelector('.memory-exclusions .ui-disclosure-row-meta')?.textContent==='2' && document.querySelector('.memory-exclusions').textContent.includes("+JSON.stringify(offline)+")");
      // An exclusion revision invalidates prior unsaved policy consent.
      await wait("!document.querySelector('.memory-policy') && Array.from(document.querySelectorAll('button')).filter(e=>e.textContent.trim()==='Edit policy').length===1");
      await click(button("Edit policy"));
      await wait(codexRead+".checked && "+claudeWrite+".checked && !"+consent+".checked && "+save+".disabled");
      // A recipient change on a background refresh discards consent. Never
      // preselect permissions from a different provider profile.
      await click(claudeWrite);
      await click(consent);
      await wait("!"+save+".disabled");
      await run(`window.fetch = async (url, options) => {
        const reply = await uiFetch(url,options);
        if (String(url)!=='/api/v1/knowledge/session-memory' || JSON.parse(options.body).action!=='list') return reply;
        const page = await reply.json();
        page.providers.find(p=>p.agent==='codex').profile='codex-fixture-v2';
        return Response.json(page);
      };void 0;`);
      await wait("!document.querySelector('.memory-policy') && document.querySelector('.session-memory').textContent.includes('Unavailable or changed')");
      await click(button("Edit policy"));
      await wait("!"+codexRead+".checked && "+claudeWrite+".checked && !"+consent+".checked && "+save+".disabled");
      await run("window.fetch=uiFetch;void 0;");
      await wait("!document.querySelector('.memory-policy') && !document.querySelector('.session-memory').textContent.includes('Unavailable or changed')");
      writeFileSync(join(memory,"policy-outage"),"",{flag:"wx"});
      await wait("document.querySelector('.session-memory')?.textContent.includes('project is unavailable') && !document.querySelector('.memory-policy')");
      await click(button("Disable automatic access"));
      await click(button("Switch to Manual"));
      await wait("document.querySelector('.session-memory [role=status]')?.textContent==='Policy saved.' && document.querySelector('.session-memory').textContent.includes('No sessions have access')");
      writeFileSync(join(memory,"disabled"),"",{flag:"wx"});
      await wait("document.querySelector('.session-code') && document.querySelector('.memory-exclusions .ui-disclosure-row-meta')?.textContent==='2'");
      console.log("Project Trusted passed draft, manual save, provider choices, consent reset, offline exclusion, inheritance, revocation, history and offline switch to Manual.");
    }
    // Inspect the new control in each theme using the product's actual CSS and native color resolution.
    const themed = await run(`(() => {
      const root = document.documentElement, original = root.getAttribute('data-theme');
      const input = document.querySelector('.evidence-search input');
      try {
        return ['light','dark','system'].map(theme => {
          if (theme==='system') root.removeAttribute('data-theme'); else root.setAttribute('data-theme',theme);
          const css = getComputedStyle(input);
          const probe = document.createElement('span');
          probe.style.cssText = 'color:var(--color-fg-primary);background:color-mix(in srgb, var(--color-fg-primary) 8%, transparent);transition:none';
          input.parentElement.append(probe);
          const expected = getComputedStyle(probe);
          // A field's fill is a share of the text colour over the surface it is on (ui-soft-fields).
          const mismatch = css.color !== expected.color || css.backgroundColor !== expected.backgroundColor;
          const diagnostic = mismatch ? [theme,css.color,css.backgroundColor,expected.color,expected.backgroundColor] : null;
          probe.remove();
          return diagnostic;
        });
      } finally { if (original===null) root.removeAttribute('data-theme'); else root.setAttribute('data-theme',original); }
    })()`);
    if (themed.some(Boolean)) throw Error("Evidence search theme mismatch: " + JSON.stringify(themed));
    const note = "Synthetic control observation 轮询仅限本地。" + "测试说明。".repeat(14) + "Cache_ID 保留 30 秒。";
    await input(".owner-records textarea", note);
    await click(`document.querySelector('[aria-label="Close settings"]')`);
    await click(button("Keep editing"));
    await wait("document.querySelector('.owner-records textarea').value === " + JSON.stringify(note));
    await click(button("Save submission"));
    await wait("document.querySelector('.owner-records select')?.options.length===2");
    await input(".evidence-search input", "CONTROL", "HTMLInputElement");
    await wait("document.querySelector('.evidence-search summary mark')?.textContent==='control'");
    const search = (query) => input(".evidence-search input", query, "HTMLInputElement");
    await search("轮询 cache_id");
    await wait("document.querySelector('.evidence-search [role=status]')?.textContent.includes('No current excerpts found')");
    const match = (mode) => input(".evidence-search select", mode, "HTMLSelectElement");
    await match("all");
    // The mode searches again by itself: every word is somewhere in the excerpt.
    await wait("document.querySelector('.evidence-search summary mark')?.textContent==='轮询'");
    await search("a b c d e f g h i");
    await wait("document.querySelector('.evidence-search [role=alert]') && !document.querySelector('.evidence-search :is(details, [role=status])')");
    await search("轮询 cache_id");
    await wait("document.querySelector('.evidence-search summary mark')?.textContent==='轮询'");
    await click("document.querySelector('.evidence-search summary')");
    await wait("document.querySelector('.evidence-search details[open] code')?.textContent.length===36");
    await wait("document.querySelector('.evidence-search .evidence-quote')?.textContent===" + JSON.stringify(note));
    await wait("Array.from(document.querySelectorAll('.evidence-search .evidence-quote mark'), m=>m.textContent).join('|')==='轮询|Cache_ID'");
    await match("phrase");
    await wait("!document.querySelector('.evidence-search details')");
    await search("CONTROL");
    await wait("document.querySelector('.evidence-search summary mark')?.textContent==='control'");
    await run(
      "const records=document.querySelector('.owner-records select');records.value=records.options[1].value;records.dispatchEvent(new Event('change',{bubbles:true}));",
    );
    if (memory) {
      await wait("!document.querySelector('.session-memory [aria-labelledby=memory-records] details')");
      await click(button("Share with sessions"));
      await click(button("Cancel"));
      await click(button("Share with sessions"));
      await click(button("Share this revision"));
      await wait("document.querySelector('.session-memory .evidence-quote')?.textContent==="+JSON.stringify(note));
      await wait("document.querySelector('.owner-records')?.textContent.includes('Authorized sessions can read this saved revision')");
    }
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
    await click(`document.querySelector('[aria-label="Close settings"]')`);
    await wait("document.querySelector('.settings dialog[open]')");
    if (!(await run("(" + button("Keep editing") + ").getClientRects().length"))) throw Error("The draft confirmation is hidden during an enrollment outage.");
    await click(button("Keep editing"));
    await run("window.failedRead = ''");
    await wait("document.querySelector('.owner-records') && !document.querySelector('.owner-records').closest('[hidden]')");
    await wait("document.querySelector('.owner-records textarea').value === 'Revised synthetic observation' && document.querySelector('.owner-records input').value === 'Synthetic criterion changed'");
    await run("window.fetch = realFetch; void 0;");
    await click(button("Apply correction"));
    await wait("document.querySelector('.evidence-search [role=status]')?.textContent.includes('No current excerpts found')");
    await input(".evidence-search input", "Revised", "HTMLInputElement");
    await wait("document.querySelector('.evidence-search summary')?.textContent==='Revised synthetic observation'");
    await wait("document.querySelector('.owner-records select')?.options[1]?.text==='Revised synthetic observation'");
    await run("const refreshedRecords=document.querySelector('.owner-records select');refreshedRecords.value=refreshedRecords.options[1].value;refreshedRecords.dispatchEvent(new Event('change',{bubbles:true}));");
    await wait("document.querySelector('.owner-records summary')?.textContent.includes('2 shown')");
    if (memory) {
      await wait("document.querySelector('.session-memory .evidence-quote')?.textContent==="+JSON.stringify(note));
      await click("document.querySelector('.session-memory [aria-labelledby=memory-records] summary')");
      await click(button("Stop sharing"));
      await click(button("Remove from Shared Memory"));
      await wait("!document.querySelector('.session-memory [aria-labelledby=memory-records] details')");
      await click(button("Share with sessions"));
      await click(button("Share this revision"));
      await wait("document.querySelector('.session-memory .evidence-quote')?.textContent==='Revised synthetic observation'");
      if (await run("document.querySelector('.session-memory').textContent.includes('Synthetic criterion changed')")) throw Error("Private correction reason appeared in shared records.");
      // The shared revision falls off the first page of a long history. The record still says it is shared, on every page.
      await run(`(async () => {
        const headers = window.ownerHeaders;
        const read = async url => (await fetch(url, {headers})).json();
        const enrollment = (await read('/api/v1/knowledge/enrollment')).active.id;
        const [row] = (await read('/api/v1/knowledge/records?enrollment='+enrollment)).rows;
        for (let n = 1, predecessor = row.id; n <= 50; n++) {
          const id = crypto.randomUUID();
          const body = n===50 ? row.body : 'Synthetic revision '+n;
          const answer = await fetch('/api/v1/knowledge/records', {method:'POST', headers, body: JSON.stringify({action:'correct',enrollment,item:row.item,id,predecessor,body,grounds:'Synthetic'})});
          if (!answer.ok) throw Error('Correction '+n+' failed: '+answer.status);
          predecessor = id;
        }
      })()`);
      const pick = index => run("(()=>{const records=document.querySelector('.owner-records select');records.selectedIndex="+index+";records.dispatchEvent(new Event('change',{bubbles:true}));})()");
      const sessions = text => "document.querySelector('.owner-records .record-sessions')?.innerText.includes("+JSON.stringify(text)+")";
      const shown = count => "document.querySelector('.owner-records .ui-disclosure-row-meta')?.textContent==='"+count+" shown'";
      const offered = "Boolean("+button("Share with sessions")+")";
      // The record is still open as it was before those corrections. Its status stays in view, and it can't be shared as it is.
      await wait(shown(50)+" && "+sessions("An earlier revision is still shared")+" && !"+offered);
      await pick(0);
      await pick(1);
      await wait(shown(50)+" && "+sessions("An earlier revision is still shared")+" && !"+offered);
      await click(button("Older revisions"));
      await wait(shown(2)+" && "+sessions("An earlier revision is still shared")+" && !"+offered);
      await click(button("Latest revisions"));
      await wait(shown(50)+" && "+sessions("An earlier revision is still shared")+" && !"+offered);
      await click(button("Stop sharing"));
      await click(button("Remove from Shared Memory"));
      await wait(shown(50)+" && "+sessions("Not shared with sessions")+" && "+offered);
      await click(button("Older revisions"));
      await wait(shown(2)+" && "+sessions("Not shared with sessions")+" && "+offered);
      // The open record is corrected elsewhere and that revision is shared: the line names the newer one.
      await run(`(async () => {
        const headers = window.ownerHeaders;
        const read = async url => (await fetch(url, {headers})).json();
        const post = async (url, body) => { const answer = await fetch(url, {method:'POST', headers, body: JSON.stringify(body)}); if (!answer.ok) throw Error(url+' '+answer.status); };
        const enrollment = (await read('/api/v1/knowledge/enrollment')).active.id;
        const latest = async () => (await read('/api/v1/knowledge/records?enrollment='+enrollment)).rows[0];
        const row = await latest();
        await post('/api/v1/knowledge/records', {action:'correct',enrollment,item:row.item,id:crypto.randomUUID(),predecessor:row.id,body:'Corrected elsewhere',grounds:'Synthetic'});
        const next = await latest();
        await post('/api/v1/knowledge/session-memory', {enrollment,action:'share',revision:next.id,digest:next.digest,actionId:crypto.randomUUID()});
      })()`);
      await wait(sessions("A newer revision is shared with sessions")+" && !"+sessions("this saved revision")+" && !"+offered);
      await pick(0);
      await pick(1);
      await wait(sessions("Authorized sessions can read this saved revision")+" && !"+offered);
      console.log("Paired Workbench passed session code, consent, contribute-only access, revocation, contribution deletion, exact share and private correction checks.");
    }
    if (process.env.KNOWLEDGE_BILLING_BLOCKED === "true") {
      await wait("document.querySelector('.claude-task')?.textContent.includes('cannot verify billing')");
      await click(button("Trust this Claude configuration"));
      await click(button("Create Task evidence collection"));
      await wait("document.querySelector('.claude-task textarea')");
      await input(".claude-task textarea", "Synthetic check only");
      const runTask = button("Authorize and run this task");
      await wait("document.querySelector('.claude-task textarea').value==='Synthetic check only' && (" + runTask + ")?.disabled");
      await click("document.querySelector('#settings-tab-agents')");
      await click(button("Discard changes"));
      await click("document.querySelector('#settings-tab-knowledge')");
      await wait("document.querySelector('.claude-task textarea')?.value===''");
      await click(button("Withdraw Claude trust"));
      await wait(button("Trust this Claude configuration"));
    } else if (process.env.KNOWLEDGE_PILOT_PREVIEW === "true") {
      await click(button("Trust this Claude configuration"));
      await click(button("Create Task evidence collection"));
      const check = "document.querySelector('.claude-task input[type=checkbox]')";
      // The open record follows both permissions, each on its own line, without being selected again.
      const says = (row, text) => "document.querySelector('.owner-records ." + row + "')?.innerText.includes(" + JSON.stringify(text) + ")";
      const listed = (text) => "document.querySelector('.claude-task fieldset')?.textContent.includes('· " + text + "')";
      const sharedNote = "document.querySelector('.owner-records')?.innerText.includes('Authorized Claude tasks can read the corrected text')";
      await wait(says("record-claude", "Not shared with Claude tasks") + " && " + says("record-sessions", "Not shared with sessions") + " && !(" + sharedNote + ")");
      await click(check);
      await click(button("Share selected"));
      await wait(listed("Shared with Claude"));
      await wait(says("record-claude", "Authorized tasks can read this record") + " && " + says("record-sessions", "Not shared with sessions") + " && " + sharedNote);
      if (await run("/\\bprivate\\b/i.test(document.querySelector('.owner-records').innerText)")) throw Error("A record Claude can read is called private.");
      // A correction still names the audience the record was opened with, so this one is refused.
      const opened = await run("document.querySelector('.owner-records textarea').value");
      await input(".owner-records textarea", "Correction for the earlier audience");
      await input(".owner-records input", "Synthetic reason", "HTMLInputElement");
      await click(button("Apply correction"));
      await wait("document.querySelector('.owner-records [role=alert]')?.textContent.includes('audience changed')");
      await input(".owner-records textarea", opened);
      await input(".owner-records input", "", "HTMLInputElement");
      await click(check);
      await click(button("Stop sharing selected"));
      await wait(listed("Not shared with Claude"));
      await wait(says("record-claude", "Not shared with Claude tasks") + " && " + says("record-sessions", "Not shared with sessions") + " && !(" + sharedNote + ")");
      await click(check);
      await click(button("Share selected"));
      await wait(listed("Shared with Claude") + " && " + sharedNote);
      await input(".claude-task textarea", "Synthetic memory task");
      await input(".owner-records textarea", "Unsent excerpt");
      await click("document.querySelector('#settings-tab-agents')");
      await wait("document.querySelector('dialog[open]')?.textContent.includes('clear the Claude task text from this form')");
      await click(button("Keep editing"));
      await wait("document.querySelector('.claude-task textarea')?.value==='Synthetic memory task' && document.querySelector('.owner-records textarea')?.value==='Unsent excerpt'");
      await input(".owner-records textarea", "");
      const observations = process.env.KNOWLEDGE_OBSERVATIONS_PREVIEW === "true";
      const allow = "Array.from(document.querySelectorAll('.claude-task label')).find(l=>l.textContent.includes('Allow unverified observations'))?.querySelector('input')";
      if (observations) {
        await click(allow);
        await wait(allow + ".checked");
        // Same enrollment, temporarily unavailable folder. Preserve text but not consent.
        await run(`window.fetch = async (url, options) => {
          const reply = await realFetch(url, options);
          if (String(url) !== '/api/v1/knowledge/enrollment' || !reply.ok) return reply;
          const page = await reply.json();
          page.active.available = false;
          return Response.json(page);
        }; void 0;`);
        await wait("!document.querySelector('.claude-task textarea') && document.querySelector('.settings').textContent.includes('original project is unavailable')");
        // The hidden text is still unsent, so leaving has to ask. Keeping it changes nothing.
        await click("document.querySelector('#settings-tab-agents')");
        await wait("document.querySelector('dialog[open]')?.textContent.includes('clear the Claude task text from this form')");
        if (await run("document.querySelector('dialog[open]').textContent.includes('excerpt or correction')")) throw Error("The outage dialog names an excerpt that isn't there.");
        await click(button("Keep editing"));
        await wait("!document.querySelector('dialog[open]') && document.querySelector('.settings').textContent.includes('original project is unavailable')");
        await run("window.fetch = realFetch; void 0;");
        await wait("document.querySelector('.claude-task textarea')?.value === 'Synthetic memory task' && !("+allow+").checked");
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
    await wait("!document.querySelector('.session-memory')");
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
