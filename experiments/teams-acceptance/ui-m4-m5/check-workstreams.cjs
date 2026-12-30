// The owner's workstream controls, seen in the page: workstreams made before there is a task, their checkouts, where
// sessions are shown, archive and restore. Run it with the matching private preview.mjs --workspace scratch folder,
// alone or after the other two checks: it changes the preview's shared grouping and can't be repeated in one preview.
// Every "browser" is a new in-memory Electron session. The only folder touched is the preview's own generated worktree,
// which is moved away for a moment and put back. No real profile, data folder or agent is read, and no agent is started.
const { app, BrowserWindow, nativeTheme } = require("electron");
const { existsSync, mkdtempSync, readFileSync, renameSync, writeFileSync } = require("node:fs");
const { basename, join, resolve } = require("node:path");
const { tmpdir } = require("node:os");
const { pathToFileURL } = require("node:url");
const scratch = resolve(process.argv[2]);
const profile = mkdtempSync(join(tmpdir(), "ac-wb-streams-"));
app.setPath("userData", profile);
app.disableHardwareAcceleration();
app.on("window-all-closed", () => {});
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const ROUTE = "/api/v1/workbench/workstreams";
const check = (ok, label) => {
  if (!ok) throw Error(label);
  console.log("PASS", label);
};

app
  .whenReady()
  .then(async () => {
    const { repo, data, pids, root } = JSON.parse(readFileSync(join(scratch, "state.json"), "utf8"));
    if (!basename(root).startsWith("ac-teams45-preview-") || data !== join(root, "data") || resolve(repo) !== process.cwd())
      throw Error("Expected the private M4/M5 preview");
    const { appBearer, pairingLink, readServerFile, readWorkbenchKey, runningEngine } = await import(pathToFileURL(join(repo, "app/engine.mjs")).href);
    const engine = await runningEngine(data);
    if (!engine || engine.pid !== pids.engine || engine.port !== 4391) throw Error("Preview changed");
    const tree = join(root, "docs-tree");
    const away = tree + ".away";
    if (!existsSync(join(tree, ".git")) || existsSync(away)) throw Error("Expected the preview's generated worktree");
    const origin = "http://127.0.0.1:4391";
    const owner = async (path, body) => {
      const authorization = "Bearer " + appBearer(readWorkbenchKey(data), readServerFile(data));
      const r = await fetch(origin + path, {
        method: body ? "POST" : "GET",
        headers: { authorization, "content-type": "application/json" },
        body: body && JSON.stringify(body),
      });
      if (!r.ok) throw Error(path + " " + r.status + " " + (await r.text()).slice(0, 200));
      return r.json();
    };
    const ledger = () => owner(ROUTE);
    /** A change made in "another window": the owner's route, at the revision it is at now. */
    const elsewhere = async (fields) => owner(ROUTE, { ...fields, expectedRevision: (await ledger()).revision });
    const board = await owner("/api/v1/working-state/board");
    const decision = board.tasks.find((t) => t.id === "ds-troubleshooting");
    const docs = decision.project;
    const parent = "codex:019b8f3e-7c21-7a40-9d5e-3f6a1c2b4d74";
    const author = parent.slice(0, -1) + "6";

    async function browser(name, { raw, path = "/?view=workspace", preload } = {}) {
      const win = new BrowserWindow({
        ...{ show: false, width: 1420, height: 900 },
        webPreferences: { sandbox: true, backgroundThrottling: false, partition: name, ...(preload && { preload, contextIsolation: false }) },
      });
      const web = win.webContents;
      const net = { posts: 0, redirect: "" };
      web.session.webRequest.onBeforeRequest({ urls: [origin + "/*"] }, (details, done) => {
        const ours = new URL(details.url).pathname === ROUTE;
        if (ours && details.method === "POST") net.posts++;
        done(ours && net.redirect ? { redirectURL: origin + net.redirect } : {});
      });
      const c = (fn, ...args) => web.executeJavaScript("(" + fn.toString() + ")(..." + JSON.stringify(args) + ")");
      const wait = async (fn, label, ...args) => {
        for (let i = 0; i < 120; i++) {
          if (await c(fn, ...args)) return console.log("PASS", name + ": " + label);
          await pause(100);
        }
        console.log(await c(() => (document.querySelector("dialog[open]") ?? document.body).innerText.slice(0, 1200)));
        await capture("error-" + name);
        throw Error(name + ": " + label);
      };
      /** Clicks the first element that has this text, or this exact label. */
      const click = async (selector, text = "", label) => {
        const hit = await c(
          (s, t, l) => {
            const el = [...document.querySelectorAll(s)].find((e) => e.innerText.includes(t) && (l === null || e.getAttribute("aria-label") === l));
            el?.focus();
            el?.click();
            return !!el;
          },
          ...[selector, text, label ?? null],
        );
        if (!hit) throw Error(name + ": " + selector + " " + (label ?? text));
        await pause(170);
      };
      const choose = async (selector, value) => {
        await c(
          (s, v) => {
            const el = document.querySelector(s);
            const type = el.tagName === "SELECT" ? HTMLSelectElement : el.tagName === "TEXTAREA" ? HTMLTextAreaElement : HTMLInputElement;
            Object.getOwnPropertyDescriptor(type.prototype, "value").set.call(el, v);
            el.dispatchEvent(new Event(el.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
          },
          selector,
          value,
        );
        await pause(170);
      };
      /** Opens a disclosure that isn't open yet. */
      const open = async (selector, text) => {
        const shut = await c((s, t) => [...document.querySelectorAll(s)].find((e) => e.innerText.includes(t))?.parentElement.open === false, selector, text);
        if (shut) await click(selector, text);
      };
      const capture = async (file) => {
        web.invalidate();
        await pause(140);
        await web.capturePage();
        await pause(120);
        writeFileSync(join(scratch, file + ".png"), (await web.capturePage()).toPNG());
      };
      const load = () => win.loadURL(origin + path);
      await win.loadURL(await pairingLink(engine, readWorkbenchKey(data)));
      await wait(() => !!document.querySelector(".topbar"), "signed in");
      if (raw !== undefined) await c((v) => localStorage.setItem("agent-connector.workspace.v1", v), raw);
      await load();
      await wait(() => !!document.querySelector(".workspaceRoot .wb"), "workspace");
      return { win, c, net, wait, click, choose, open, capture, load };
    }
    const title = (text) => document.querySelector(".titleLine h1")?.textContent === text;
    const closed = () => !document.querySelector("dialog[open]");
    const step = (s) => document.querySelector("dialog[open] .orgForm")?.dataset.step === s;
    const inList = (list, text) => !!document.querySelector(`dialog[open] [data-list="${list}"] ul`)?.innerText.includes(text);

    if(process.argv.includes("--roles")){
      const {id}=(await ledger()).workstreams.find(w=>w.name==="Role exercise"&&w.project===docs);
      const task={project:docs,id:"ds-delegation",title:"Check scoped roles",objective:"Confirm explicit authority",acceptance:["Recorded"]};
      const W="/api/v1/working-state/";
      await owner(W+"tasks",{action:"import",file:{schema:"tasks/1",tasks:[task]}});
      const current=async()=>owner(W+"board?context=workbench");
      const t=(await current()).tasks.find(t=>t.id===task.id);
      await elsewhere({action:"place-tasks",tasks:[{project:docs,id:t.id,createdAt:t.createdAt,expectedTaskRevision:t.revision}],workstream:id});
      const before=await ledger();
      const grants=(await current()).designations.map(d=>d.id);
      const {win,c,click,wait,choose,open,capture}=await browser("scopes");
      await click(".streamLink","Role exercise");
      await wait(title,"workstream", "Role exercise");
      const roles=".inspection .wb-workstream-roles";
      const form=".inspection .wb-role-delegation[open]";
      const dialog="dialog.wb-role-dialog[open]";
      await click(roles+" button","Assign role");
      await wait(f=>document.querySelector(f)?.innerText.includes("No eligible sessions listed for this project.") &&
        document.querySelector(f+" [name=session]")?.disabled && document.querySelector(f+" .ui-button--primary")?.disabled,
        "closed synthetic sessions not eligible",dialog);
      await click(dialog+" button","Cancel");
      check(await c(()=>document.activeElement.matches(".wb-workstream-roles button") && document.activeElement.innerText.includes("Assign role")),"cancel returns to Assign role");
      const granted=(await current()).roleScopes.grants;
      check(granted.length===1&&granted[0].scope===id&&granted[0].session===parent,"only designated scope");
      await click("#ds-delegation .selectTask");
      await open(".inspection summary","Delegated to Project");
      await choose(form+" select",id);
      await click(form+" button","Review delegation");
      await wait(f=>document.querySelector(f)?.innerText.includes("Confirm delegation"),"delegate preview",dialog);
      await click(dialog+" button","Confirm delegation");
      await wait(()=>document.querySelector(".inspection")?.innerText.includes("Delegated to Role exercise"),"delegated");
      await click(".streamLink","Role exercise");
      await open(roles+" summary","Delegated tasks");
      await wait(f=>document.querySelector(f)?.innerText.includes("Suspend scope"),"recovery available",roles);
      await click(roles+" button","Suspend scope");
      await wait(f=>document.querySelector(f)?.innerText.includes("pending proposals"),"suspension effects",dialog);
      await capture("scope-suspension");
      await click(dialog+" button","Confirm suspension");
      await wait(f=>document.querySelector(f)?.innerText.includes("Suspended"),"suspension shown",roles);
      const after=await current();
      check(after.roleScopes.grants.length===0&&after.roleScopes.tasks.some(x=>x.task===t.id&&x.suspended),"authority ended and no fallback");
      check(JSON.stringify(after.designations.map(d=>d.id))===JSON.stringify(grants),"existing project designations");
      check((await ledger()).revision===before.revision,"display placement unchanged");
      await click("#ds-delegation .selectTask");
      await open(".inspection summary","Suspended");
      await choose(form+" select","");
      await click(form+" button","Review delegation");
      await wait(f=>document.querySelector(f)?.innerText.includes("Confirm delegation"),"explicit return preview",dialog);
      await click(dialog+" button","Confirm delegation");
      await wait(()=>document.querySelector(".inspection")?.innerText.includes("Delegated to Project"),"explicit recovery");
      const recovered=await current();
      check(!recovered.roleScopes.tasks.some(x=>x.task===t.id)&&recovered.tasks.find(x=>x.id===t.id).revision===t.revision+3,"revision chain survives recovery");
      check(!recovered.roleScopes.grants.length,"no role restored");
      win.destroy();
      return;
    }

    // The second session has the owner's own choice, which no binding may move.
    await elsewhere({ action: "place-sessions", sessions: [author], target: { kind: "unassigned" } });

    // A reorder changes only display order. A session move still needs one owner confirmation.
    {
      const make = async (name, project = docs) => (await elsewhere({ action: "create", project, name })).workstream;
      const first = await make("Order A"), last = await make("Order B"), foreign = await make("Other project", null);
      const {c, wait, click, open, net, win} = await browser("order");
      const ordered = (a,b) => {
        const ids = [...document.querySelectorAll("[data-stream-row]")].map(x => x.dataset.streamRow);
        return ids.includes(a) && ids.includes(b) && ids.indexOf(a) < ids.indexOf(b);
      };
      await wait(ordered, "initial order", first,last);
      const begin = (id, session = false) => {
        const source = document.querySelector(session ? '[data-id="'+id+'"].person' : '[data-stream-row="'+id+'"] .streamLink');
        if (!source?.draggable) return false;
        const dataTransfer = new DataTransfer();
        const send = (el,type,y) => el.dispatchEvent(new DragEvent(type,{bubbles:true,cancelable:true,dataTransfer,clientY:y}));
        window.dragTo = (target,type="dragover",side=0.25) => {
          const el=typeof target === "string" ? document.querySelector('[data-stream-row="'+target+'"]') : target;
          // Keep the hover outside the auto-scroll band, which cancels the reveal timer.
          if(type==='dragover' && el.hasAttribute('data-reveal')) el.scrollIntoView({block:'center'});
          const box=el.getBoundingClientRect();
          return !send(el,type,Math.round(box.top+side*box.height));
        };
        window.endDrag = () => send(source,"dragend",0);
        return send(source,"dragstart",0);
      };
      const end = () => window.endDrag();
      const drop = (id,side) => {
        const accepted=window.dragTo(id,"dragover",side);
        window.dragTo(id,"drop",side);
        window.endDrag();
        return accepted;
      };
      const before=await ledger();
      check(await c(begin,last) && !(await c(drop,foreign,0.25)) && net.posts===0,"cross-project reorder rejected");
      check(await c(begin,last) && !(await c(drop,first,0.75)) && net.posts===0,"unchanged order sends nothing");
      await c(begin,last);
      await c(id=>window.dragTo(id),first);
      await wait(()=>!!document.querySelector('[data-insert="before"]'),"insertion marker before drop");
      await c(()=>window.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape"})));
      await wait(()=>!document.querySelector("[data-insert]"),"Escape clears insertion marker");
      check(!await c(drop,first,0.25),"payload ignored after Escape");
      check(net.posts===0,"reorder cancellation has no effect");
      await c(begin,last);
      await c(id=>window.dragTo(id),first);
      await wait(()=>!!document.querySelector("[data-insert]"),"marker set before revision change");
      await elsewhere({action:"rename",workstream:first,name:"Order A changed"});
      await wait(()=>[...document.querySelectorAll(".streamLink")].some(el=>el.querySelector("span")?.firstChild?.textContent==="Order A changed"),"concurrent update visible");
      await wait(()=>!document.querySelector("[data-insert]"),"refresh clears stale marker");
      check(!await c(drop,first,0.25) && net.posts===0,"stale order rejected");
      await c(()=>{
        const animate=Element.prototype.animate;
        window.moves=0;
        Element.prototype.animate=function(...args){
          if(this.hasAttribute("data-stream-row"))window.moves++;
          return animate.apply(this,args);
        };
      });
      check(await c(begin,last) && await c(drop,first,0.25),"move before accepted");
      await wait(ordered,"order applied from engine",last,first);
      check(await c(()=>matchMedia("(prefers-reduced-motion: reduce)").matches || window.moves>=2),"accepted rows move smoothly");
      check(await c(closed) && net.posts===1,"one reorder, no confirmation dialog");
      await c(()=>{
        const media=window.matchMedia.bind(window);
        window.matchMedia=q=>q.includes("reduced-motion")?{matches:true}:media(q);
        window.moves=0;
      });
      check(await c(begin,last) && await c(drop,first,0.75),"move after accepted");
      await wait(ordered,"original order restored",first,last);
      const after=await ledger();
      check(await c(()=>window.moves===0) && net.posts===2,"reduced motion skips animation");
      check(JSON.stringify(before.sessions)===JSON.stringify(after.sessions) && JSON.stringify(before.tasks)===JSON.stringify(after.tasks),"order preserves session and task choices");
      await open(".collections summary","Unassigned");
      await c(id=>document.querySelector('[data-stream-row="'+id+'"]').closest(".projectNav").querySelector(".line .square").click(),first);
      await wait(id=>!document.querySelector('[data-stream-row="'+id+'"]'),"project collapsed",first);
      check(await c(begin,author,true),"owner-pinned session can start a preview");
      await c(()=>window.dragTo([...document.querySelectorAll(".projectNav>.line")].find(e=>e.innerText.includes("docs-site"))));
      await wait(ordered,"hover opens folded project",first,last);
      await c(end);
      await wait(id=>!document.querySelector('[data-stream-row="'+id+'"]'),"cancel restores disclosure",first);
      await c(()=>[...document.querySelectorAll(".projectNav>.line")].find(e=>e.innerText.includes("docs-site")).querySelector(".square").click());
      await wait(ordered,"project reopened",first,last);
      await c(id=>document.querySelector('[data-stream-row="'+id+'"] .streamToggle').click(),first);
      await c(begin,author,true);
      await c(id=>window.dragTo(document.querySelector('[data-stream-row="'+id+'"] .line')),first);
      await wait(id=>document.querySelector('[data-stream-row="'+id+'"] .streamToggle')?.getAttribute("aria-expanded")==="true","hover opens folded workstream",first);
      await c(id=>{window.dragTo(document.querySelector('[data-stream-row="'+id+'"] .line'),"drop");window.endDrag()},first);
      await wait(()=>document.querySelector("dialog[open]")?.innerText.includes("replaces your saved placement"),"owner override called out");
      check(await c(()=>!document.querySelector('dialog[open] input[type="checkbox"]')) && net.posts===2,"one-step confirmation without redundant selection");
      await click('dialog[open] [aria-label="Close"]');
      check((await ledger()).sessions.find(s=>s.session===author)?.target.kind==="unassigned","cancel preserves owner choice");
      await c(()=>{const rail=document.querySelector(".navScroll");rail.style.height="155px";rail.style.flex="none";rail.style.maxHeight="155px";rail.scrollTop=0});
      await c(begin,last);
      await c(()=>window.dragTo(document.querySelector(".navScroll"),"dragover",0.99));
      await wait(()=>document.querySelector(".navScroll").scrollTop>15,"lower edge scrolls");
      await c(()=>window.dragTo(document.querySelector(".navScroll"),"dragover",0.01));
      await wait(()=>document.querySelector(".navScroll").scrollTop===0,"upper edge scrolls");
      await c(end);
      win.destroy();
      for(const workstream of [first,last,foreign]) await elsewhere({action:"archive",workstream});
    }

    // The engine lists an unknown-parent subagent at the root. It must remain readable but immovable.
    {
    const subagentPreload=join(profile,"synthetic-parent.js");
    writeFileSync(subagentPreload,`const real=window.fetch;
    window.fetch=async (...args)=>{
      const answer=await real(...args);
      if (String(args[0])!=="/api/sessions") return answer;
      const sessions=await answer.json();
      const one=sessions.find(x=>x.key==="${parent}");
      sessions.push({...one,key:"codex:orphan",sessionId:"orphan",parentKey:null,title:"Unknown parent fixture"});
      return new Response(JSON.stringify(sessions),{headers:{"content-type":"application/json"}});
    };`);
    const {workstream: destination} = await elsewhere({action:"create",project:docs,name:"Drop target"});
    const {c,wait,click,open,net}=await browser("placement-edge",{preload:subagentPreload});
    await open(".generalGroup summary","General sessions");
    await wait(()=>document.querySelector('.generalGroup [data-id="codex:orphan"]')!==null,"subagent with unknown parent stays visible");
    const drag = (key,finish) => {
      const source = document.querySelector('.generalGroup .person[data-id="'+key+'"]');
      const target = [...document.querySelectorAll(".streamLink")].find(e=>e.querySelector("span")?.firstChild?.textContent==="Drop target");
      const dataTransfer = new DataTransfer();
      const send = (el,type) => el.dispatchEvent(new DragEvent(type,{bubbles:true,cancelable:true,dataTransfer}));
      if (!source.draggable) return "disabled";
      if (finish !== "external") send(source,"dragstart");
      const allowed = !send(target,"dragover");
      if (finish !== "cancel") send(target,"drop");
      send(source,"dragend");
      return allowed;
    };
    check(await c(drag,"codex:orphan","move")==="disabled","unknown-parent sessions cannot drag");
    check(await c(()=>document.querySelector(".generalGroup .sessionBranch .sessionBranch .person")?.draggable===false),"native children cannot drag");
    check(!await c(drag,parent,"external") && await c(closed),"foreign drag ignored");
    check(await c(drag,parent,"cancel") && await c(closed),"cancelled drag opens nothing");
    await c(key=>{
      const src=document.querySelector('.generalGroup .person[data-id="'+key+'"]');
      const dst=[...document.querySelectorAll(".collections summary")].find(el=>el.innerText.includes("Unassigned"));
      const dataTransfer=new DataTransfer();
      for(const [target,type] of [[src,"dragstart"],[dst,"dragover"],[dst,"drop"],[src,"dragend"]])
        target.dispatchEvent(new DragEvent(type,{bubbles:true,cancelable:true,dataTransfer}));
    },parent);
    await wait(()=>document.querySelector('dialog[open] select[aria-label="Display under"]')?.selectedOptions[0]?.text==="Unassigned","Unassigned is explicitly selected");
    await click('dialog[open] [aria-label="Close"]');
    check(net.posts===0,"Unassigned preview closes without a write");
    check(await c(drag,parent,"move"),"valid destination accepts a drag");
    await wait(id=>document.querySelector('dialog[open] select[aria-label="Display under"]')?.value===id,"drop previews exact destination",destination);
    check(net.posts===0,"drop does not write");
    await elsewhere({action:"rename",workstream:destination,name:"Changed target"});
    await wait(()=>document.querySelector("dialog[open] [role=alert]")?.innerText.includes("changed"),"stale drop withdrawn");
    await click('dialog[open] [aria-label="Close"]');
    await elsewhere({action:"rename",workstream:destination,name:"Drop target"});
    await wait(()=>[...document.querySelectorAll(".streamLink")].some(e=>e.querySelector("span")?.firstChild?.textContent==="Drop target"),"destination refreshed");
    check(await c(drag,parent,"move"),"new drag is possible");
    await wait(id=>document.querySelector('dialog[open] select[aria-label="Display under"]')?.value===id,"new preview",destination);
    await click("dialog[open] button","Move 1 session");
    await wait(closed,"confirmed drag completes");
    check(net.posts===1 && (await ledger()).sessions.find(s=>s.session===parent)?.target.workstream===destination,"one owner placement");
    await elsewhere({action:"place-sessions",sessions:[parent],target:{kind:"automatic"}});
    await elsewhere({action:"archive",workstream:destination});
    await wait(k=>!!document.querySelector('.generalGroup [data-id="'+k+'"]'),"automatic placement restores the branch",parent);
    await click('.generalGroup .moveSessions');
    await wait(()=>!!document.querySelector('dialog[open] [data-session]'),"move options");
    const canMove=await c(()=>!!document.querySelector('dialog[open] [data-session="codex:orphan"]'));
    const canMoveParent=await c((key)=>!!document.querySelector('dialog[open] [data-session="'+key+'"]'),parent);
    await click('dialog[open] [aria-label="Close"]');
    await click('.generalGroup [data-id="codex:orphan"]');
    await wait(()=>!!document.querySelector(".inspection [role=tab]"),"unknown-parent session opens");
    await click(".inspection [role=tab]","Details");
    const one=await c(()=>!!document.querySelector('.inspection [aria-label="Display under"]'));
    const hasJoin=await c(()=>document.querySelector('.inspection').innerText.includes("Create & Join Workstream"));
    check(canMoveParent && net.posts===1,"real top session stays eligible, no other writes");
    check(!canMove&&!one&&!hasJoin,"all unknown parent entry points suppressed");

    }
    nativeTheme.themeSource = "light";
    const a = await browser("owner");
    const { c, wait, click, choose, open, capture, net } = a;
    const expandBinding = (root) => c((path) => {
      const button = [...document.querySelectorAll("[data-binding] button")].find(el => el.getAttribute("aria-label") === "Rebind " + path);
      const details = button.closest("details");
      if (!details.open) details.querySelector("summary").click();
    },root);
    const visit = async (name) => {
      await click(".streamLink", name);
      await wait(title, name + " is open", name);
    };
    const submit = (text) => click("dialog[open] button", text);
    const close = () => click('dialog[open] [aria-label="Close"]');
    const page = async (name) => {
      if (await c((text) => document.querySelector(".stream-scroll > h2")?.innerText === text, name)) return;
      if (await c(() => !!document.querySelector(".stream-back"))) await click(".stream-back");
      await click(".stream-inspector .ui-nav-row", name);
      await wait((label) => document.querySelector(".stream-scroll > h2")?.innerText === label, "inspector opens " + name,
        name === "pending decision" ? "Pending decisions" : name);
    };
    // Batch selection never writes. The separate review must show the exact number chosen.
    const mover = (text, off) => {
      const root = document.querySelector("dialog[open] .orgForm");
      const button = [...(root?.querySelectorAll(".actions button") ?? [])].find(b => b.innerText === "Review move");
      const n = root?.querySelectorAll("li[data-session] input:checked").length;
      return !!button && text === "Move " + n + (n === 1 ? " session" : " sessions") &&
        (button.disabled || button.getAttribute("aria-disabled") === "true") === off;
    };
    const reviewMove = async (count) => {
      const action = "Move " + count + (count === 1 ? " session" : " sessions");
      await wait(mover, action + " chosen", action, false);
      const posted = net.posts;
      await submit("Review move");
      await wait((label, n) => {
        const review = document.querySelector('dialog[open] [data-step="move-review"]');
        const confirm = review?.querySelector(".actions .ui-button--primary");
        return review?.querySelector("h3") === document.activeElement &&
          confirm?.innerText === label && !confirm.disabled && confirm.getAttribute("aria-disabled") !== "true" &&
          review.querySelectorAll("li").length === n && review.innerText.includes("Tasks, reviews, access and roles stay unchanged");
      }, action + " separately reviewed", action, count);
      check(net.posts === posted, "reviewing the move wrote nothing");
    };

    // ---- workstreams before tasks ----
    check(net.posts === 0, "nothing is sent on load");
    async function make(name, project) {
      await click(".newWorkstream", "New workstream");
      await choose("dialog[open] select[name=project]", project);
      await choose("dialog[open] input[name=name]", name);
      if (name === "Rehearsal") await capture("workstream-new");
      await submit("Create workstream");
      await wait(title, name + " is made and opened", name);
      const { workstreams } = await ledger();
      const made = workstreams.find((w) => w.name === name);
      check(made.project === project && (await c(closed)), name + " is in the ledger");
      return made.id;
    }
    const one = await make("Rehearsal", docs);
    await wait(() => !!document.querySelector(".content")?.innerText.includes("No tasks"), "an empty workstream can be read");
    const loose = await make("Loose ends", "");
    await wait(() => [...document.querySelectorAll(".projectNav>.line")].some((e) => e.innerText.includes("No project")), "work with no project is listed");
    const two = await make("Second", docs);

    await visit("Rehearsal");
    await page("Manage workstream");
    await choose(".stream-management textarea[name=name]", "Rehearsal one");
    await click(".stream-back");
    await page("Manage workstream");
    check(await c(() => document.querySelector(".stream-management textarea[name=name]")?.value === "Rehearsal one"), "Overview keeps an unfinished rename");
    await click(".stream-management button", "Save name");
    await wait(title, "renamed", "Rehearsal one");
    await click('.stream-position button[aria-label="Move down"]');
    await wait(() => {
      const names = [...document.querySelectorAll(".streamLink")].map((e) => e.querySelector("span")?.firstChild?.textContent);
      return names.indexOf("Rehearsal one") > names.indexOf("Second");
    }, "moved past its neighbour in the list");
    check(await c(() => document.activeElement?.matches('.stream-position [aria-label="Move down"]')), "the keyboard stays on the control");
    check(await c(() => {
      const down = document.querySelector('.stream-position [aria-label="Move down"]');
      const [at, total] = document.querySelector(".stream-position [role=status]").innerText.split(" of ").map(Number);
      return at === total && (down.disabled || down.getAttribute("aria-disabled") === "true");
    }), "the last position disables moving down again");
    let now = await ledger();
    const place = (id) => now.workstreams.find((w) => w.id === id).position;
    check(place(one) > place(two) && now.workstreams.find((w) => w.id === one).name === "Rehearsal one", "name and order are on the same id");
    await capture("workstream-manage");

    // ---- checkouts ----
    await page("Checkouts");
    await click(".inspection .checkout-add");
    await choose("dialog[open] input[name=path]", tree);
    const { revision } = await ledger();
    await submit("Preview");
    await wait(step, "a typed checkout is previewed", "ready");
    check((await ledger()).revision === revision, "the preview wrote nothing");
    await elsewhere({ action: "rename", workstream: loose, name: "Loose" });
    await wait(step, "a change in another window makes the preview stale", "stale");
    const sent = net.posts;
    await submit("Bind checkout");
    check(net.posts === sent && !(await ledger()).bindings.length, "a stale preview confirms nothing");
    await submit("Preview again");
    await wait(step, "previewed again", "ready");
    await submit("Bind checkout");
    await wait(step, "bound", "done");
    await close();

    await wait((path) => [...document.querySelectorAll("[data-suggestion]")].some((e) => e.dataset.suggestion === path), "a verified checkout is suggested", docs);
    await c(path=>[...document.querySelectorAll("[data-suggestion]")].find(x=>x.dataset.suggestion===path).querySelector("summary").click(),docs);
    await click("[data-suggestion] button", "", "Bind " + docs);
    await submit("Preview");
    await wait(step, "the suggestion is previewed", "ready");
    check(await c(inList, "placed", "Synthetic handoff"), "the preview names the session it places");
    check(!(await c(inList, "placed", "Synthetic author")), "and leaves out the one the owner placed");
    await capture("workstream-bind");
    const before = net.posts;
    await c(() => {
      const confirm = [...document.querySelectorAll("dialog[open] button")].find((e) => e.innerText === "Bind checkout");
      confirm.click();
      confirm.click();
    });
    await wait(step, "the suggestion is bound", "done");
    check(net.posts === before + 1, "two clicks are one write");
    await close();
    const matchOf = (view, key) => view.matches.find((m) => m.session === key);
    now = await ledger();
    const bound = now.bindings.find((b) => b.root === docs);
    check(matchOf(now, parent)?.workstream === one && matchOf(now, parent).applies && !matchOf(now, author), "the session shows through its checkout");

    await expandBinding(docs);
    await click("[data-binding] button", "", "Rebind " + docs);
    await choose("dialog[open] select[name=workstream]", two);
    await submit("Preview");
    await wait(step, "the rebind is previewed", "ready");
    check((await c(inList, "affected", "Synthetic handoff")) && !(await c(inList, "placed", "Synthetic")), "earlier matches are apart from new ones");
    await capture("workstream-rebind");
    await submit("Rebind checkout");
    await wait(step, "rebound", "done");
    now = await ledger();
    check(matchOf(now, parent).workstream === one && now.bindings.findLast((b) => b.id === bound.id).workstream === two, "the earlier match stays where it was");
    await submit("Move them");
    await reviewMove(1);
    await submit("Move 1 session");
    await wait(closed, "moved");
    const choiceOf = async (key) => (await ledger()).sessions.find((s) => s.session === key)?.target;
    check((await choiceOf(parent)).workstream === two, "the move is the owner's choice");

    // ---- where a session is shown ----
    const under = 'select[aria-label="Display under"]';
    const says = (text) => !!document.querySelector(".placing")?.innerText.includes(text);
    await click(`.streamNav .person[data-id="${parent}"]`);
    await wait(() => !!document.querySelector(".inspection [role=tab]"), "the session is open");
    await click(".inspection [role=tab]", "Details");
    await wait(says, "the inspector says the owner chose it", "You chose this place");
    await choose(under, "auto");
    await wait(says, "Automatic doesn't promise what only the engine can verify", "checks its earlier verified match again");
    check((await choiceOf(parent)).workstream === two, "nothing is saved before it is confirmed");
    await c(() => document.querySelector(".placing").scrollIntoView({ block: "end" }));
    await capture("placement-automatic");
    await click(".placing button", "Save placement");
    await wait(says, "the engine found its match again", "verified its checkout");
    check((await choiceOf(parent)) === undefined, "the choice is cleared");
    for (const [value, kind, why] of [
      ["", "unassigned", "Unassigned. You chose"],
      ["general:" + docs, "general", "General. You chose"],
    ]) {
      await choose(under, value);
      await click(".placing button", "Save placement");
      await wait(says, "shown by choice: " + kind, why);
      check((await choiceOf(parent)).kind === kind, kind + " is in the ledger");
    }

    await elsewhere({ action: "place-sessions", sessions: [author], target: { kind: "general", project: docs } });
    await click(".crumb button");
    await open(".generalGroup summary", "General sessions");
    await wait((a,b) => [a,b].every(id=>document.querySelector(`.generalGroup .person[data-id="${id}"]`)), "two sessions are in General",author,parent);
    await click(".moveSessions");
    check(await c(() => !document.querySelector('dialog[open] [aria-label^="Move Synthetic child"]')), "a native subagent isn't offered on its own");
    await click("dialog[open] li input");
    await choose("dialog[open] " + under, one);
    await reviewMove(2);
    await capture("move-several");
    await submit("Back");
    check(await c(() => document.activeElement.matches('dialog[open] select[aria-label="Display under"]')), "Back focuses the existing destination");
    check(await c((id) => document.activeElement.value === id, one), "Back keeps the chosen destination");
    await reviewMove(2);
    await submit("Move 2 sessions");
    await wait(closed, "both are moved at once");
    now = await ledger();
    check(
      [parent, author].every((key) => now.sessions.find((s) => s.session === key).target.workstream === one),
      "one move, both choices",
    );
    // ---- archive and restore ----
    const subject = { project: docs, id: decision.id, createdAt: decision.createdAt, expectedTaskRevision: decision.revision };
    await elsewhere({ action: "place-tasks", tasks: [subject], workstream: one });
    await open(".attentionList summary", "Task decisions");
    const waits = () => document.querySelector(".attentionList").innerText.includes("Add a troubleshooting page");
    check(await c(waits), "a task of it waits under Task decisions");
    await visit("Rehearsal one");
    await page("pending decision");
    await wait(() => !!document.querySelector(".inspection")?.innerText.includes("Add a troubleshooting page"), "its task waits for the owner");
    await page("Manage workstream");
    await click(".stream-management button", "Archive workstream");
    await wait(() => {
      const text = document.querySelector("dialog[open]")?.innerText;
      return text?.includes("1 task and 2 sessions stay") && text.includes("Task decisions") && text.includes("1 checkout will place no new session");
    }, "archiving says what it does");
    await capture("workstream-archive");
    await submit("Archive workstream");
    await wait(() => document.querySelector(".titleLine .wb-tag")?.innerText === "Archived", "archived, and still readable");
    check(await c(waits), "and still waits there once it is archived");
    now = await ledger();
    check(now.tasks.some((t) => t.workstream === one) && now.sessions.filter((s) => s.target.workstream === one).length === 2, "what is in it stays in it");

    await page("Manage workstream");
    await elsewhere({ action: "create", project: docs, name: "Rehearsal one" });
    await wait(() => !!document.querySelector(".inspection")?.innerText.includes("Type another name"), "its name was taken meanwhile");
    renameSync(tree, away);
    try {
      await choose(".stream-management textarea[name=name]", "Rehearsal restored");
      await click(".stream-management button", "Restore");
      await wait(title, "restored under another name", "Rehearsal restored");
    } finally {
      renameSync(away, tree);
    }
    now = await ledger();
    const treeNow = () => now.bindings.findLast((b) => b.root === tree);
    check(now.workstreams.find((w) => w.id === one).state === "active" && now.tasks.some((t) => t.workstream === one), "on the same id, with what it held");
    check(treeNow().state === "inactive" && treeNow().reason === "missing", "a checkout that was gone isn't taken back");
    await page("Checkouts");
    await wait(() => document.querySelector('[data-binding][data-state="inactive"]')?.innerText.includes("gone or can't be verified"), "and the conflict is shown");
    await capture("workstream-restored");
    await expandBinding(tree);
    await click("[data-binding] button", "", "Rebind " + tree);
    await submit("Preview");
    await wait(step, "the checkout is verified again", "ready");
    await submit("Rebind checkout");
    await wait(step, "and bound again", "done");
    await close();
    await expandBinding(tree);
    await click("[data-binding] button", "", "Unbind " + tree);
    await submit("Preview");
    await wait(step, "the unbind is previewed", "ready");
    await submit("Unbind checkout");
    await wait(step, "unbound", "done");
    await close();
    now = await ledger();
    check(treeNow().state === "retired" && treeNow().generation === 2, "its generations are kept");

    // ---- another window changes what is being placed ----
    // Two matches of one checkout, under one title: the second session is given the first one's name in this browser.
    const { workstream: brief } = await elsewhere({ action: "create", project: docs, name: "Briefly" });
    await elsewhere({ action: "place-sessions", sessions: [parent, author], target: { kind: "automatic" } });
    now = await ledger();
    check(
      [parent, author].every((key) => matchOf(now, key)?.applies),
      "both sessions show through the checkout",
    );
    await c((key) => localStorage.setItem("agent-connector.sidebar.v1", JSON.stringify({ sessions: { [key]: { name: "Synthetic handoff" } } })), author);
    await a.load();
    await wait(() => !!document.querySelector(".workspaceRoot .wb"), "the workspace is back");
    await visit("Second");
    await page("Checkouts");
    await expandBinding(docs);
    await click("[data-binding] button", "", "Unbind " + docs);
    await submit("Preview");
    await wait(step, "the unbind of both is previewed", "ready");
    for (const key of [parent, author]) {
      const row = `dialog[open] [data-list="affected"] [data-session="${key}"]`;
      await open(row + " summary", "Session key");
      check(await c((selector, id) => {
        const details = document.querySelector(selector + " details[open]");
        return details?.querySelector("code")?.textContent === id && !!details.querySelector('[aria-label="Copy session key"]');
      }, row, key), "a duplicate title discloses its full session key with a copy action");
    }
    check((await c(inList, "affected", parent)) && (await c(inList, "affected", author)), "the preview tells two sessions of one title apart");
    await submit("Unbind checkout");
    await wait(step, "their checkout is unbound", "done");
    await submit("Move them");
    const inDialog = "dialog[open] " + under;
    const offers = (id) => !!document.querySelector(`select[aria-label="Display under"] option[value="${id}"]`);
    const chosenPlace = () => document.querySelector('dialog[open] select[aria-label="Display under"]').value;
    const dialogSays = (text) => !!document.querySelector("dialog[open]")?.innerText.includes(text);
    await wait(mover, "both are offered in one move", "Move 2 sessions", false);
    check((await c(chosenPlace)) === "general:" + docs, "with General first");
    const names = await c(() => [...document.querySelectorAll("dialog[open] li[data-session] input")].map((e) => e.getAttribute("aria-label")));
    check(new Set(names).size === 2 && names.every((x) => x.startsWith("Move Synthetic handoff")), "their checkboxes have names of their own");

    // The place chosen is archived: no other place is taken for it, not even the one offered first.
    const unmoved = async () => (await choiceOf(parent)) === undefined;
    let quiet = net.posts;
    await choose(inDialog, brief);
    await wait(mover, "another place is chosen", "Move 2 sessions", false);
    await reviewMove(2);
    await elsewhere({ action: "archive", workstream: brief });
    await wait(mover, "the chosen place is archived elsewhere, and the move waits", "Move 2 sessions", true);
    check((await c(chosenPlace)) === "ask" && (await c(dialogSays, "isn't offered any more")), "a place is asked for again");
    await capture("move-place-gone");
    await submit("Review move");
    check(net.posts === quiet && (await unmoved()) && (await choiceOf(author)) === undefined, "nothing is sent, to General or anywhere");
    await elsewhere({ action: "restore", workstream: brief });
    await wait(offers, "it is restored elsewhere", brief);
    check((await c(chosenPlace)) === "ask" && (await c(mover, "Move 2 sessions", true)), "and isn't chosen again by itself");
    await choose(inDialog, brief);
    await wait(mover, "until the owner does", "Move 2 sessions", false);

    // One session of the batch is moved: the other isn't moved alone before the owner has seen it.
    quiet = net.posts;
    await reviewMove(2);
    await elsewhere({ action: "place-sessions", sessions: [author], target: { kind: "general", project: docs } });
    await wait(mover, "one is moved elsewhere, and the batch is kept and waits", "Move 2 sessions", true);
    check((await c(dialogSays, "2 of 2 chosen")) && (await c(dialogSays, "Changed since you chose it")), "what was reviewed stays shown, with what changed");
    await capture("move-stale");
    await submit("Review move");
    check(net.posts === quiet && (await unmoved()), "no smaller batch is sent");
    await elsewhere({ action: "place-sessions", sessions: [author], target: { kind: "automatic" } });
    await wait(() => !document.querySelector("dialog[open]").innerText.includes("Changed since you chose it"), "it is moved back elsewhere");
    check(await c(mover, "Move 2 sessions", true), "and the batch still waits for a review");
    await elsewhere({ action: "place-sessions", sessions: [author], target: { kind: "general", project: docs } });
    await wait(dialogSays, "it is moved once more", "Changed since you chose it");
    await submit("Review again");
    await wait(mover, "reviewed again, with the one that is left", "Move 1 session", false);
    check(net.posts === quiet && (await c(chosenPlace)) === brief, "the review itself sends nothing, and keeps the place");
    await reviewMove(1);
    await submit("Move 1 session");
    await wait(closed, "then it is moved");
    check((await choiceOf(parent)).workstream === brief && (await choiceOf(author)).kind === "general", "where the owner chose, and the other stays");

    // One session, in its inspector: the same two changes.
    const spare = (await ledger()).workstreams.find((w) => w.name === "Rehearsal one" && w.project === docs && w.state === "active").id;
    const row = `.streamNav .person[data-id="${parent}"]`;
    await wait((s) => !!document.querySelector(s), "the session is listed there", row);
    await click(row);
    await wait(() => !!document.querySelector(".inspection [role=tab]"), "it is open");
    await click(".inspection [role=tab]", "Details");
    await wait(says, "its place is read", "You chose this place");
    const unsaved = () => !document.querySelector(".placing .actions button");
    quiet = net.posts;
    await choose(under, spare);
    await wait(says, "a place is chosen for it", "Will show under");
    await elsewhere({ action: "archive", workstream: spare });
    await wait(says, "that place is archived elsewhere, and the choice is dropped in words", "your unsaved choice was dropped");
    check(await c(unsaved), "nothing is left to save");
    await elsewhere({ action: "restore", workstream: spare });
    await wait(offers, "that place is back", spare);
    check(await c(unsaved), "and isn't chosen again by itself");
    await choose(under, spare);
    check((await c(says, "Will show under")) && !(await c(says, "was dropped")), "it can be chosen again");
    await elsewhere({ action: "place-sessions", sessions: [parent], target: { kind: "unassigned" } });
    await wait(says, "the session is moved elsewhere, and the choice is dropped in words", "your unsaved choice was dropped");
    check((await c(unsaved)) && net.posts === quiet && (await choiceOf(parent)).kind === "unassigned", "and nothing is saved over it");
    await choose(under, spare);
    await click(".placing button", "Save placement");
    await wait(says, "a choice made on what is shown is saved", "You chose this place");
    check((await choiceOf(parent)).workstream === spare && !(await c(says, "was dropped")), "and isn't taken for a change elsewhere");
    // The shortcut is strictly owner-operated. No session text prepopulates the name.
    const joinLabel = "Create & Join Workstream";
    const openJoin = () => click(".placing button", joinLabel);
    const enterName = (name) => choose("dialog[open] input[name=name]", name);
    const disabledJoin = () => !!document.querySelector("dialog[open] button.primary")?.disabled;
    quiet = net.posts;
    await openJoin();
    check(await c(() => document.querySelector("dialog[open] input[name=name]")?.value === ""), "the shortcut starts blank");
    await choose("dialog[open] select[name=project]", docs);
    await enterName(" REHEARSAL   ONE ");
    check(await c(() => !!document.querySelector("#join-name-error")), "duplicate name recognized");
    await enterName("Checkout audit");
    check(await c(disabledJoin), "a new name alone cannot replace an explicit choice");
    await click("dialog[open] input[type=checkbox]");
    check(!(await c(disabledJoin)), "owner can explicitly replace the named choice");
    await capture("create-join-light");
    await elsewhere({ action: "create", project: docs, name: "Parallel work" });
    await wait(() => !!document.querySelector("dialog[open] [role=alert]") && !document.querySelector("dialog[open] input[name=name]"), "stale shortcut cannot save");
    await close();
    check(net.posts === quiet && (await choiceOf(parent)).workstream === spare, "opening, editing and closing do not write");
    await openJoin();
    await choose("dialog[open] select[name=project]", docs);
    await enterName("Checkout audit");
    await click("dialog[open] input[type=checkbox]");
    const beforeJoin = await ledger();
    nativeTheme.themeSource = "dark";
    await wait(
      () => window.matchMedia("(prefers-color-scheme: dark)").matches && document.querySelector("dialog[open] input[name=name]")?.value === "Checkout audit",
      "dark theme and reviewed name are applied",
    );
    // Force the hidden window to paint at a new size. Otherwise capturePage can return the previous light frame.
    a.win.setContentSize(1150, 830);
    await pause(650);
    await capture("create-join-dark");
    await submit(joinLabel);
    await wait(closed, "combined action returns to the session");
    const afterJoin = await ledger();
    const joined = afterJoin.workstreams.find((w) => w.project === docs && w.name === "Checkout audit");
    check(joined && (await choiceOf(parent)).workstream === joined.id && afterJoin.revision === beforeJoin.revision + 1 && net.posts === quiet + 1,
      "one POST and one revision create and pin the selected session");
    await wait(says, "the inspector reflects the new destination", "Checkout audit");
    await visit("Second");

    // ---- dark, narrow, and read-only ----
    nativeTheme.themeSource = "dark";
    await capture("workstream-dark");
    await c(() => document.querySelector(".crumb button").focus());
    a.win.setContentSize(680, 800);
    await pause(650);
    await click('[aria-label="Open inspector"]');
    await wait(() => !!document.querySelector(".inspection")?.innerText.includes("Manage workstream"), "the controls fit a narrow window");
    await capture("workstream-narrow");
    await click(".ui-dialog--side[open]");
    await click('[aria-label="Open navigation"]');
    await click(".newWorkstream");
    await wait(() => {
      const body = document.querySelector("dialog[open] .reading");
      return !!body?.querySelector(".orgForm") && body.scrollWidth <= body.clientWidth;
    }, "a new workstream can be made there, with nothing cut off");
    await capture("workstream-narrow-new");
    const posted = net.posts;
    net.redirect = "/api/v1/none";
    await elsewhere({ action: "rename", workstream: loose, name: "Loose ends" });
    await wait(() => document.querySelector("dialog[open] button.primary")?.getAttribute("aria-disabled") === "true", "a grouping that can't be read is read-only");
    await choose("dialog[open] input[name=name]", "Never");
    await submit("Create workstream");
    check(net.posts === posted, "and nothing is sent");
    net.redirect = "";

    // ---- other browsers ----
    const own = JSON.stringify({ tasks: {}, sessions: { [parent]: JSON.stringify([docs, "Mine"]) } });
    const pending = await browser("pending", { raw: own });
    await pending.wait(() => !!document.querySelector('.orgNotice[data-pending="true"]'), "its own grouping waits for a choice");
    check(await pending.c(() => !document.querySelector(".newWorkstream, .moveSessions")), "and has no control that would write");
    await pending.load();
    check(pending.net.posts === 0, "nothing is sent while it is pending");

    // An engine with workstreams and no task: the board's answer is emptied on its way to the page.
    const preload = join(profile, "no-tasks.js");
    writeFileSync(
      preload,
      `const real = window.fetch;
      window.fetch = async (...args) => {
        const answer = await real(...args);
        if (!String(args[0]).startsWith("/api/v1/working-state/board")) return answer;
        return new Response(JSON.stringify({ ...(await answer.json()), tasks: [] }), { headers: { "content-type": "application/json" } });
      };`,
    );
    for (const [name, path] of [
      ["bare", "/"],
      ["linked", "/?view=workspace"],
    ]) {
      const empty = await browser(name, { path, preload });
      await empty.click(".streamLink", "Second");
      await empty.wait(title, "an empty workstream is reached with no task at all", "Second");
      check(empty.net.posts === 0, "and nothing is sent");
    }
  })
  .then(
    () => app.exit(0),
    (e) => {
      console.error(e.message.replace(/pair=[^ ]+/g, "pair=..."));
      app.exit(1);
    },
  );
