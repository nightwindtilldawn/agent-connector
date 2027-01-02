const { app, BrowserWindow, nativeTheme } = require("electron");
const { writeFileSync } = require("node:fs");
const { join } = require("node:path");
const { VIEWER_DIR: dir, VIEWER_LABEL: label, VIEWER_OUT: out, VIEWER_ORIGIN: origin, VIEWER_APP: bearer } = process.env;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
app.setPath("userData", join(dir, "profile"));
app.whenReady().then(async () => {
  const w = new BrowserWindow({ show: false, useContentSize: true, width: 1420, height: 910, webPreferences: { offscreen: true, backgroundThrottling: false } });
  const web = w.webContents;
  const run = code => web.executeJavaScript(code);
  let writes = 0;
  web.session.webRequest.onBeforeRequest((request, next) => {
    const path = new URL(request.url).pathname;
    if (path.startsWith("/api/v1/knowledge/") && request.method !== "GET") {
      // The existing Shared Memory panel posts its read-only list request.
      const body = request.uploadData?.[0]?.bytes?.toString();
      if (path !== "/api/v1/knowledge/session-memory" || !body || JSON.parse(body).action !== "list") writes++;
    }
    next({});
  });
  web.session.webRequest.onBeforeSendHeaders((request, next) => {
    if (new URL(request.url).origin === origin) {
      request.requestHeaders.Authorization = "Bearer " + bearer;

    }
    next({ requestHeaders: request.requestHeaders });
  });
  const wait = async code => {
    for (let i = 0; i < 65; i++) {
      if (await run("Boolean(" + code + ")")) return;
      await sleep(80);
    }
    throw Error("Timed out waiting for " + code + "\n" + await run("document.body.innerText.slice(-1200)"));
  };
  const click = async query => {
    await wait(query);
    await run("("+query+").focus();("+query+").click();void 0");
  };
  const entry = "Array.from(document.querySelectorAll('#settings-panel button')).find(b=>b.innerText.includes('Memory viewer'))";
  const mode = text => click("Array.from(document.querySelectorAll('.mx-modes button,.mx-modes label')).find(b=>b.innerText.trim()==="+JSON.stringify(text)+")");
  const action = text => click("Array.from(document.querySelectorAll('.mx-work button')).find(b=>b.innerText.trim()==="+JSON.stringify(text)+")");
  const contains = text => "document.querySelector('.mx-layout')?.innerText.includes("+JSON.stringify(text)+")";
  for (const theme of ["light","dark"]) {
    nativeTheme.themeSource = theme;
    for (const [size,width,height,zoom] of [["wide",1420,910,1],["narrow",575,820,1],["125",1280,900,1.25],["150",1280,900,1.5],["compact",640,900,2],["zoom",1280,900,2]]) {
      const shot = async name => {
        await sleep(260);
        const file = [label,theme,size,name].join("-");
        const image = await web.capturePage();
        writeFileSync(join(out,file+".png"),image.toPNG());
        writeFileSync(join(out,file+".small.png"),image.resize({width:Math.min(930,image.getSize().width)}).toPNG());
        const bad = await run("Array.from(document.querySelectorAll('.mx-layout,.mx-grid,.mx-work,.mx-rail,.mx-inspect,.mx-modes,.mx-leaf,.mx-hub,.memory-explorer .ui-dialog-body')).filter(el=>el.scrollWidth>el.clientWidth+2).map(el=>[el.className,el.scrollWidth,el.clientWidth])");
        if (bad.length) throw Error(file+" overflow "+JSON.stringify(bad));
        console.log(file);
      };
      w.setContentSize(width,height);
      await w.loadURL(origin);
      web.setZoomFactor(zoom);
      await run("localStorage.setItem('theme','"+theme+"')");
      await w.loadURL(origin);
      await click("document.querySelector('[aria-label=Settings]')");
      await click("document.querySelector('#settings-tab-knowledge')");
      await wait("document.querySelector('.owner-records textarea')");
      if (label === "before") { await shot("settings"); continue; }
      await wait(entry);
      await shot("settings");
      // Opening a read-only view must not commit or discard an owner draft.
      const draft = theme === "dark" && size === "zoom";
      if (draft) await run(`const editor=document.querySelector('.owner-records textarea');
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(editor,'Unsaved owner draft');
        editor.dispatchEvent(new Event('input',{bubbles:true}));void 0`);
      await click(entry);
      if (process.env.VIEWER_DENSE) {
        await mode("Universal graph");
        await wait("document.querySelectorAll('.mx-star button').length===164");
        if(size!=="wide") await run("document.querySelector('.mx-work').scrollIntoView({block:'start'})");
        await shot("topics");
        await wait("document.querySelectorAll('.mx-sky line[data-tone=correction]').length===1");
        await wait("document.querySelectorAll('.mx-sky line[data-tone=suggested]').length>0");
        await wait("document.querySelector('.mx-tools [aria-label=\"Reset graph zoom\"]').innerText==='100%'");
        const collisions = await run(`(() => {
          const boxes = [...document.querySelectorAll('.mx-star button,.mx-caption,.mx-topic strong')].map(el=>({...el.getBoundingClientRect().toJSON(),tag:el.tagName}));
          return boxes.flatMap((b,i)=>boxes.slice(i+1).filter(c=>Math.min(b.right,c.right)-Math.max(b.left,c.left)>1 && Math.min(b.bottom,c.bottom)-Math.max(b.top,c.top)>1).map(c=>[b,c])).slice(0,2);
        })()`);
        if(collisions.length) throw Error("Overlapping graph controls or captions: "+JSON.stringify(collisions));
        const box = () => run(`(() => {
          const sky = document.querySelector('.mx-sky').getBoundingClientRect();
          const port = document.querySelector('.mx-universe').getBoundingClientRect();
          return {x:sky.x-port.x,y:sky.y-port.y,w:sky.width,h:sky.height,pw:port.width,ph:port.height,
            selected:document.querySelector('.mx-star [aria-pressed=true]').dataset.node};
        })()`);
        const before = await box();
        if (size === "wide") {
          const p = await run(`(() => {
            const b=document.querySelector('.mx-universe').getBoundingClientRect();
            for(let y=Math.floor(b.y+70);y<b.bottom-80;y+=12)for(let x=Math.floor(b.x+120);x<b.right-80;x+=12){
              const el=document.elementFromPoint(x,y);
              if(el?.classList.contains('mx-sky'))return {x,y,dx:x-b.x,dy:y-b.y};
            }
          })()`);
          if(!p) throw Error("No drag surface");
          const {x,y}=p;
          web.sendInputEvent({type:'mouseMove',x,y});
          web.sendInputEvent({type:'mouseDown',button:'left',clickCount:1,x,y});
          web.sendInputEvent({type:'mouseMove',modifiers:['leftButtonDown'],x:x+41,y:y+29});
          web.sendInputEvent({type:'mouseUp',button:'left',clickCount:1,x:x+41,y:y+29});
          await sleep(180);
          const moved=await box();
          if(Math.abs(moved.x-before.x-41)>1||Math.abs(moved.y-before.y-29)>1||moved.selected!==before.selected)throw Error("Pan at 100% failed "+JSON.stringify({before,moved}));
          const wheel=async deltaY=>{
            web.sendInputEvent({type:"mouseMove",x,y});
            web.sendInputEvent({type:"mouseWheel",x,y,deltaX:0,deltaY,canScroll:true});
            await sleep(350);
            const b=await box();
            const drift=Math.hypot(p.dx-(b.x+(p.dx-moved.x)*b.w/moved.w),p.dy-(b.y+(p.dy-moved.y)*b.h/moved.h));
            console.log("Cursor drift (CSS px)",drift);
            if(drift>1||b.selected!==before.selected)throw Error("Lost wheel anchor or selection");
            return b;
          };
          if((await wheel(120)).w<=moved.w)throw Error("Wheel did not zoom in");
          await shot("anchored");
          if(Math.abs((await wheel(-120)).w-moved.w)>1)throw Error("Wheel did not reverse");
          await run(`(() => {
            const el=document.querySelector(".mx-universe");
            const send=extra=>el.dispatchEvent(new WheelEvent("wheel",{bubbles:true,cancelable:true,deltaY:-3,deltaMode:1,...extra}));
            if(!send({ctrlKey:true})||!send({shiftKey:true})||send({}))throw Error("Wheel scope");
          })()`);
          await sleep(260);
          if((await box()).w<=moved.w)throw Error("Line wheel did not zoom in");
          // One event per frame. Restarting the animation clock on every
          // event can leave the view frozen until the stream finishes.
          const stream=await run(`(async()=>{
            const port=document.querySelector(".mx-universe"),sky=port.firstElementChild;
            const widths=[];
            for(let i=0;i<12;i++){
              await new Promise(requestAnimationFrame);
              widths.push(sky.getBoundingClientRect().width);
              port.dispatchEvent(new WheelEvent("wheel",{cancelable:true,deltaY:-12,clientX:${x},clientY:${y}}));
            }
            return widths;
          })()`);
          if(stream[10]<=stream[0]+5)throw Error("Sustained wheel stalled "+stream.join(","));
          await sleep(350);
        }
        if(size!=="wide") await run("document.querySelector('.mx-tools').scrollIntoView({block:'end'})");
        await action("Fit graph");
        await sleep(180);
        const fitted=await box();
        if(fitted.selected!==before.selected || fitted.x < -1 || fitted.y < -1 || Math.abs(2*fitted.x+fitted.w-fitted.pw)>1 || Math.abs(2*fitted.y+fitted.h-fitted.ph)>1)throw Error("Fit "+JSON.stringify(fitted));
        await wait("document.querySelector('.mx-network [aria-label=\"Zoom out\"]').disabled");
        if(size==="compact"||size==="zoom") await wait(`(() => {
          const b=document.querySelector('.mx-sky').getBoundingClientRect();
          return b.top>=document.querySelector('.mx-toolbar').getBoundingClientRect().bottom-1 && b.bottom<=innerHeight+1;
        })()`);
        await shot("fit");
        if(fitted.w<before.w-1){
          if(size==="narrow"){
            const aim = await run(`(() => {
              const b=document.querySelector('.mx-overview').getBoundingClientRect();
              const x=Math.round(b.x+b.width*.34),y=Math.round(b.y+b.height*.65);
              return {x,y,dx:x-b.x,dy:y-b.y};
            })()`);
            const {x,y}=aim;
            web.sendInputEvent({type:"mouseMove",x,y});
            web.sendInputEvent({type:"mouseDown",x,y,button:"left",clickCount:1});
            web.sendInputEvent({type:"mouseUp",x,y,button:"left",clickCount:1});
            await wait("!document.querySelector('.mx-sky').inert");
            const detail=await box();
            if(Math.hypot(aim.dx-detail.x-(aim.dx-fitted.x)*detail.w/fitted.w,aim.dy-detail.y-(aim.dy-fitted.y)*detail.h/fitted.h)>1)throw Error("Overview click lost its anchor");
            await action("Fit graph");
          }
          await click("document.querySelector('.mx-overview')");
          await wait("!document.querySelector('.mx-sky').inert");
          await wait("document.activeElement?.dataset.node");
          const entered=await box();
          if(Math.abs(entered.w-before.w)>1)throw Error("Overview did not return to interactive scale");
        }
        const choose = value => run(`(()=>{const s=document.querySelector('.mx-network select');s.value=${JSON.stringify(value)};s.dispatchEvent(new Event('change',{bubbles:true}))})()`);
        await choose("Team");
        await wait("document.querySelectorAll('.mx-star button').length<40 && document.querySelectorAll('.mx-star button').length>10");
        const corrected = "document.querySelector('.mx-star button[aria-label*=\"Correction to M2000\"]')";
        await click(corrected);
        await wait("document.querySelector('.mx-inspect')?.innerText.includes('Reported correction to')");
        await action("Neighbors");
        await wait("document.querySelectorAll('.mx-star button').length===2");
        if(size==="wide"){
          await shot("neighbors");
          await run("("+corrected+").focus();void 0");
          web.sendInputEvent({type:"keyDown",keyCode:"Right"});
          web.sendInputEvent({type:"keyUp",keyCode:"Right"});
          await wait("document.activeElement?.dataset.node && document.activeElement!=="+corrected);
          web.sendInputEvent({type:"keyDown",keyCode:"Enter"});
          web.sendInputEvent({type:"char",keyCode:"\r"});
          web.sendInputEvent({type:"keyUp",keyCode:"Enter"});
          await wait("document.querySelector('.mx-inspect').innerText.includes('Reported correction from')");
          const selected=".mx-star button[aria-pressed=true]";
          const pos=()=>run(`(()=>{const b=document.querySelector('${selected}').getBoundingClientRect();return {x:Math.round(b.x+b.width/2),y:Math.round(b.y+b.height/2)}})()`);
          const unpanned=await pos();
          web.sendInputEvent({type:"keyDown",keyCode:"Right",modifiers:["shift"]});
          web.sendInputEvent({type:"keyUp",keyCode:"Right",modifiers:["shift"]});
          await sleep(150);
          if(Math.abs(unpanned.x-(await pos()).x-60)>1)throw Error("Keyboard pan failed");
          await action("Fit graph");
          await sleep(150);
          const p=await pos();
          web.sendInputEvent({type:'mouseMove',...p});
          web.sendInputEvent({type:'mouseDown',button:'left',clickCount:1,...p});
          web.sendInputEvent({type:'mouseMove',modifiers:['leftButtonDown'],x:p.x+45,y:p.y-40});
          web.sendInputEvent({type:'mouseUp',button:'left',clickCount:1,x:p.x+45,y:p.y-40});
          await sleep(220);
          if((await pos()).x-p.x<40)throw Error("Node did not move");
          await action("Fit graph");
          await sleep(120);
          if((await pos()).x-p.x<40)throw Error("Fit discarded a manual node position");
          await action("100%");
          await sleep(150);
          if(Math.abs((await pos()).x-p.x)>1)throw Error("Reset did not restore node");
          await action("Show all");
          await wait("document.querySelectorAll('.mx-star button').length===164");
          await shot("correction");
        }
        continue;
      }
      await wait(contains("The shared copy stayed pinned."));
      if(await run(contains("Corrections stay private")+" || "+contains("only the exact revision the owner shared"))) throw Error("Private text on entry");
      await shot("opening");
      await mode("Universal graph");
      await wait("document.querySelectorAll('.mx-star button').length===8");
      await wait(contains("Owner only"));
      await wait(contains("Observation"));
      await wait(contains("Shared copy"));
      if (await run("document.querySelectorAll('.mx-sky line[data-tone]').length!==2")) throw Error("Expected a citation and an earlier pin");
      if (size !== "wide") await run("document.querySelector('.mx-work').scrollIntoView({block:'start'})");
      await shot("universal");
      if(size==="wide"){
        await click("document.querySelector('.mx-work [aria-label=\"Zoom in\"]')");
        await wait(contains("125%"));
        await action("125%");
        await run(`const graphSearch=document.querySelector('.mx-search input');
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(graphSearch,'Share the latest project decisions');
          graphSearch.dispatchEvent(new Event('input',{bubbles:true}));void 0`);
        await wait("document.querySelectorAll('.mx-star button').length===1");
        await run(`Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(graphSearch,'');
          graphSearch.dispatchEvent(new Event('input',{bubbles:true}));void 0`);
        await wait("document.querySelectorAll('.mx-star button').length===8");
      }
      await click(`document.querySelector('.mx-star button[aria-label^="Owner record · Shared"]')`);
      await wait("document.querySelector('.mx-inspect')?.innerText.includes('Correction reason · Owner only') && "+contains("Private planning note."));
      if (size === "wide") await shot("visibility");
      const narrow = await run("document.querySelector('.mx-layout').clientWidth<=720");
      const observation = "document.querySelector('.mx-star button[aria-label^=Observation]')";
      await click(observation);
      await wait("document.querySelector('.mx-inspect')?.innerText.includes('Cites')");
      if (narrow) {
        const revealed = "(()=>{const body=document.querySelector('.mx-inspect .mx-body').getBoundingClientRect();return body.top>=document.querySelector('.mx-toolbar').getBoundingClientRect().bottom-2 && body.top<innerHeight-20})()";
        await wait(revealed);
        await shot("graph-inspector");
        await run("document.querySelector('.mx-layout').scrollTop=0");
        await click(observation);
        await wait(revealed);
      }
      await click("document.querySelector('.mx-inspect .ui-list-row button')");
      await wait("document.querySelector('.mx-inspect')?.innerText.includes('Corrections stay private')");
      if (narrow) await run("document.querySelector('.mx-layout').scrollTop=0");
      await mode("Memory map");
      await wait(contains("The shared copy stayed pinned."));
      if (narrow) {
        await sleep(120);
        if (await run("document.querySelector('.mx-layout').scrollTop>50")) throw Error("Stale graph selection scrolled the map");
      }
      if (await run(contains("Private planning note."))) throw Error("Owner correction reason leaked into preview");
      if(await run(contains("Corrections stay private")+" || "+contains("only the exact revision the owner shared"))) throw Error("Private wording retained after graph");
      await mode("Owner records");
      await wait(contains("Sessions can read"));
      await wait(contains("Linked records"));
      await wait("Math.abs(document.querySelector('.memory-explorer').getBoundingClientRect().bottom-innerHeight)<2");
      await shot("map");
      if (size !== "wide") {
        await run("document.querySelector('.mx-work').scrollIntoView({block:'start'})");
        await shot("links");
        await run("document.querySelector('.mx-inspect').scrollIntoView({block:'start'})");
        await shot("inspector");
        await run("document.querySelector('.mx-layout').scrollIntoView({block:'start'})");
      }
      await action("Project");
      await wait(contains("Records on this page"));
      await click("document.querySelector('[aria-label=\"Next map group\"]')");
      await wait(contains("5–5 of 5"));
      await action("Linked records");
      await click("document.querySelector('.mx-work [aria-label=\"Zoom in\"]')");
      await wait(contains("125%"));
      await action("125%");
      await run("window.dispatchEvent(new KeyboardEvent('keydown',{key:'k',ctrlKey:true,bubbles:true,cancelable:true}));void 0");
      await wait("document.activeElement?.type==='search'");
      await mode("Reasoning");
      await wait(contains("Cited by observation"));
      await shot("reasoning");
      await mode("History");
      await wait(contains("Revision history"));
      await shot("history");
      await click("document.querySelector('.mx-event button')");
      await wait(contains("A previous version of the owner record is still shared."));
      await action("Compare revisions");
      await wait("document.querySelector('.mx-comparison')");
      if (size === "wide") await shot("compare");
      await mode("Library");
      await wait("document.querySelector('.mx-view-library')");
      await shot("library");
      await click("document.querySelectorAll('.mx-view-library .mx-list button')[1]");
      await wait("document.querySelector('.mx-inspect')?.innerText.includes('independent review')");
      await wait("document.activeElement === document.querySelectorAll('.mx-view-library .mx-list button')[1]");
      // While the engine emits unrelated changes every 500ms, even a
      // slower response must be displayed. Delay every read, not just one.
      if (size === "wide") await run(`const network=window.fetch.bind(window);
        window.fetch=async (...args)=>{const response=await network(...args);
          if(String(args[0]).includes("/knowledge/viewer"))await new Promise(r=>setTimeout(r,1100));
          return response;};void 0`);
      await mode("Observations");
      await wait(contains("Unverified"));
      if(size==="wide")await run("window.fetch=network;void 0");
      await mode("Shared preview");
      await wait(contains("The shared copy stayed pinned."));
      if (await run(contains("Corrections stay private")+" || "+contains("only the exact revision the owner shared"))) throw Error("Private wording in preview");
      await shot("shared");
      if(size==="wide"){
        await mode("Memory map");
        await action("Project");
        await wait("document.querySelector('.mx-origin')?.innerText.includes('Reported grounds')");
        // Return two identical responses, both invalidated in flight.
        // Hold the next read to see if the old body is published.
        await run(`const read=window.fetch.bind(window);window.viewerReads=0;
          window.fetch=async (...a)=>{
            if(!String(a[0]).includes('/knowledge/viewer'))return read(...a);
            const index=++viewerReads;
            const result=await read(...a);
            if(index<=2){
              const data=await result.json();
              data.rows[0].body="Obsolete wording";
              await new Promise(resolve=>window['finishOld'+index]=resolve);
              return new Response(JSON.stringify(data),{headers:{'content-type':'application/json'}});
            }
            if(index===3){
              await new Promise(resolve=>window.finishFailed=resolve);
              return new Response("", {status:503});
            }
            if(index===4)await new Promise(resolve=>window.finishNew=resolve);
            return result;
          };void 0`);
        const refresh = "document.querySelector('[aria-label=\"Refresh memory\"]')";
        await click(refresh);
        await wait("window.finishOld1");
        await click(refresh);
        await run("window.finishOld1()");
        await wait("window.finishOld2");
        await sleep(180);
        if(await run(contains("Obsolete wording"))) throw Error("Published a stale response");
        await run("document.dispatchEvent(new Event('visibilitychange'));window.finishOld2()");
        await wait("window.finishFailed");
        await sleep(180);
        if(await run(contains("Obsolete wording"))) throw Error("Published a stale response");
        await run("document.dispatchEvent(new Event('visibilitychange'));window.finishFailed()");
        await wait("window.finishNew");
        await sleep(180);
        if(await run(contains("Memory is unavailable"))) throw Error("Published an invalidated error");
        await run("window.finishNew();window.fetch=read;void 0");
        await wait("!document.querySelector('[aria-label=\"Refresh memory\"]').disabled");
        await mode("Library");
      }
      await mode("Owner records");
      await wait(contains("Sessions can read"));
      await run(`const filter=document.querySelector('.mx-layout input[type=search]');
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(filter,"Budget changes");
        filter.dispatchEvent(new Event('input',{bubbles:true}));void 0;`);
      await wait("document.querySelectorAll('.mx-list button').length===1");
      await click("document.querySelector('.mx-list button')");
      await wait("document.querySelector('.mx-inspect')?.innerText.includes('Budget changes')");
      await mode("Shared preview");
      await wait(contains("The shared copy stayed pinned."));
      await mode("Owner records");
      await wait(contains("Sessions can read"));
      if (theme === "dark" && size === "zoom") {
        writeFileSync(join(dir,"correct"),"");
        await wait(contains("The next correction arrived automatically."));
        // A temporary enrollment outage unmounts only the viewer. No
        // orphaned dialogs or subscriptions may survive behind the editor.
        await run(`const online=window.fetch.bind(window);window.outage=true;window.extraReads=0;
          window.fetch=(...args)=>{
            const url=String(args[0]);
            if(url.includes('/knowledge/viewer'))window.extraReads++;
            if(window.outage&&url.includes('/knowledge/enrollment'))return Promise.resolve(new Response('',{status:503}));
            return online(...args);
          };void 0`);
        await wait("document.querySelector('.owner-records')?.closest('[hidden]')");
        await wait("!document.querySelector('.mx-layout')");
        await run("window.extraReads=0;window.outage=false");
        await wait("!document.querySelector('.owner-records')?.closest('[hidden]') && "+entry);
        await sleep(1800);
        if(await run("window.extraReads || Array.from(document.querySelectorAll('#settings-panel button')).filter(b=>b.innerText.includes('Memory viewer')).length!==1"))throw Error("Viewer did not clean up on enrollment failure");
        await run("window.fetch=online;void 0");
        await click(entry);
        await wait(contains("The shared copy stayed pinned."));
        if(await run(contains("The next correction arrived automatically.")))throw Error("Private correction visible on reopen");
        await mode("Owner records");
        await wait(contains("The next correction arrived automatically."));
      }
      await run("document.querySelector('.memory-explorer').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));void 0");
      await wait("!document.querySelector('.mx-layout') && document.activeElement === "+entry);
      if (draft) {
        await wait("document.querySelector('.owner-records textarea')?.value==='Unsaved owner draft'");
        await click("document.querySelector('[aria-label=\"Close settings\"]')");
        await click("Array.from(document.querySelectorAll('button')).find(b=>b.innerText.trim()==='Keep editing')");
        await wait("document.querySelector('.owner-records textarea')?.value==='Unsaved owner draft'");
      }
    }
  }
  if (writes) throw Error("Unexpected memory writes");
  console.log("PASS",label);
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
