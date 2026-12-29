// UI_PREVIEW_POLISH=1, --agents-only. Run the same interactions on the two builds.
const assert = require("node:assert/strict");
module.exports = async ({w,run,wait,shot,sleep,label})=>{
  w.webContents.debugger.attach("1.3");
  await w.webContents.debugger.sendCommand("Emulation.setFocusEmulationEnabled",{enabled:true});
  const before=label==="before", q=s=>"document.querySelector("+JSON.stringify(s)+")";
  const click=async s=>{const el=q(s);await wait(el);await run(el+".focus();"+el+".click();void 0");await sleep(120)};
  const key=keyCode=>{for(const type of ["keyDown","keyUp"])w.webContents.sendInputEvent({type,keyCode})};
  for(const [theme,width,zoom] of [["light",1280,1],["dark",1280,1],["dark",570,1],["light",640,2]]){
    const id=theme+"-"+width+"-"+zoom+"x";
    w.setSize(width,960);w.webContents.setZoomFactor(zoom);
    await run('localStorage.removeItem("settings.integrations.v1");localStorage.setItem("theme","'+theme+'");location.replace("/");void 0');
    await sleep(640);
    await wait(q('[aria-label=Settings]'));
    await run(`window.writes=[];window.original=window.fetch.bind(window);window.fetch=(url,opts)=>{
      if((opts?.method??"GET")!=="GET" && /billing|quotas|launchers|hooks|setup/.test(String(url))) {writes.push(String(url));throw Error("unexpected write")};
      return original(url,opts)
    };void 0`);
    const snap=async name=>{
      await sleep(180);
      const over=await run("Array.from(document.querySelectorAll('.settings-panel,.agent-pane:not([hidden]),.ui-group-body,.ui-dialog[open],.ui-dialog-body,.catalog-line,.usage-shell,.usage-chart,.manage-title')).filter(e=>e.clientWidth&&e.scrollWidth>e.clientWidth+1).map(e=>[e.className,e.scrollWidth,e.clientWidth])");
      if(!before)assert.deepEqual(over,[],name);
      await shot(label+"-"+name+"-"+id);
      console.log(id,name,over);
    };
    const hover=async (s,name)=>{
      await run(q(s)+".scrollIntoView({block:'center'});void 0");await sleep(200);
      const [x,y,gap]=await run("(()=>{const e="+q(s)+",r=e.getBoundingClientRect(),p=e.closest('.ui-group-body').getBoundingClientRect();return [r.left+12,r.top+r.height/2,p.width-r.width]})()");
      const at={x:Math.round(x*zoom),y:Math.round(y*zoom)};
      w.webContents.sendInputEvent({type:'mouseMove',...at});
      await wait(q(s)+".matches(':hover')","real hover "+name);
      if(!before)assert.ok(Math.abs(gap)<=2.1,"inset row "+gap);
      await snap(name);
      if(!before && name==="related"){
        w.webContents.sendInputEvent({type:"mouseDown",button:"left",clickCount:1,...at});
        await wait(q(s)+".matches(':active')","pressed");
        await snap("pressed");
        w.webContents.sendInputEvent({type:"mouseMove",x:1,y:1});
        w.webContents.sendInputEvent({type:"mouseUp",x:1,y:1,button:"left",clickCount:1});
      }
      w.webContents.sendInputEvent({type:'mouseMove',x:1,y:1});
    };
    await click('[aria-label=Settings]');
    await click('#settings-tab-agents');
    await wait(q('.agent-pane:not([hidden]) .summary-stats')+"?.innerText.includes('%')");
    await snap("integrations");
    if(!before){
      const hero='[data-profile=claude] .agent-hero', finish=hero+' button', profile=q('[data-profile=claude]');
      const banner=await run(q(hero)+".innerText");
      assert.match(banner,/Connection unverified/);
      assert.match(banner,/· Max/);
      assert.doesNotMatch(banner,/Connected|Reply plugin|Max plan/);
      assert.match(banner,/Finish setup/);
      assert.match(await run(profile+".innerText"),/Default model[\s\S]*Ask each time[\s\S]*Supported sessions[\s\S]*Anthropic API/);
      const stamp=q('[data-profile=claude] time.limit-reset');
      assert.ok(await run(stamp+".innerText.startsWith('Resets in ') && "+stamp+".title===new Date("+stamp+".dateTime).toLocaleString()"));
      await click(finish);
      await wait(q(".agent-details[open]")+"?.innerText.includes('Reply plugin')","setup drawer");
      key("Escape");await wait("document.activeElement==="+q(finish),"setup focus return");
      const trend=q('[data-profile=claude] .summary-link .agent-trend');
      await run(trend+".scrollIntoView({block:'center'});void 0");await sleep(200);
      const [x,y]=await run("(()=>{const r="+trend+".getBoundingClientRect();return [r.left+r.width/2,r.top+r.height/2]})()");
      w.webContents.sendInputEvent({type:"mouseMove",x:Math.round(x*zoom),y:Math.round(y*zoom)});
      await wait(q(".summary-stats .ui-tooltip:popover-open")+"?.textContent.includes('Reported tokens per')","trend hover");
      assert.ok(await run("(()=>{const row="+trend+".closest('button');return Math.abs(row.getBoundingClientRect().width-row.closest('.ui-group-body').getBoundingClientRect().width)<2.1})()"),"full-width usage row");
      await snap("trend");
      w.webContents.sendInputEvent({type:"mouseMove",x:1,y:1});
      await wait("!"+q(".summary-stats .ui-tooltip:popover-open"),"trend leave");
    }
    if(!before && zoom===2){
      // At this width the plan can push Finish setup onto a new line. A late
      // account read must not shift the restored row, or trap focus on failure.
      const usage='[data-profile=claude] [data-return=usage-claude]';
      for(const fail of [false,true]){
        await run(q(usage)+".focus();void 0");
        const panel=q(".settings-panel"), top=await run(panel+".scrollTop");
        await click(usage);await wait(q(".usage-page"));
        await run(`{
          const previous=window.fetch;
          window.finishAccount=null;
          window.fetch=(url,options)=>{
            if(url!=="/api/registry")return previous(url,options);
            window.fetch=previous;
            return new Promise(resolve=>window.finishAccount=()=>resolve(${fail?'new Response("",{status:503})':'previous(url,options)'}));
          };
        }void 0`);
        await click(".manage-back");
        await wait("window.finishAccount && "+q('[data-profile=claude] .summary-link .agent-trend')+" && "+q('[data-profile=claude] .summary-stats')+"?.innerText.includes('%')","return with account pending");
        assert.equal(await run(q(".agent-workspace")+".getAttribute('aria-busy')"),"true");
        await run("window.finishAccount();void 0");
        await wait("document.activeElement==="+q(usage)+" && "+q(".agent-workspace")+".getAttribute('aria-busy')==='false'","usage focus after account read");
        await run("new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))");
        assert.ok(Math.abs(await run(panel+".scrollTop")-top)<=1,"usage return scroll after account read");
        console.log(id,"account read",fail?"failed":"late","restored",top);
      }
    }
    await hover('[data-profile=claude] [data-return^=messaging-]',"related");
    await hover('[data-profile=claude] [data-return^=billing-]',"api");
    if(!before)await require("./api-route.cjs")({run,wait,shot:name=>snap("requirements"),key,prefix:label,page:"agents"});
    const trigger=before?'[data-profile=claude] .agent-details>summary':'[data-profile=claude] .details-open';
    await click(trigger);
    if(before)await run(q(trigger)+".scrollIntoView({block:'start'});void 0");
    await snap("details");
    if(before)await click(trigger);
    else{
      const drawer=q(".agent-details[open]");
      const [cw,dw]=await run("[innerWidth,"+drawer+".getBoundingClientRect().width]");
      assert.ok(Math.abs(dw-(cw<=600?cw:460))<2,"drawer width "+dw+"/"+cw);
      key("Tab");await wait(drawer+".contains(document.activeElement)&&document.activeElement.matches(':focus-visible')","drawer keyboard focus");
      key("Escape");await wait("document.activeElement==="+q(trigger),"drawer focus return");
    }
    await run("document.querySelector('.settings-panel').scrollTop=0");
    await click(".catalog-open");await snap("catalog");
    if(!before){
      key("Tab");const segment="dialog[open] .ui-segmented button";
      await wait(q(segment)+"===document.activeElement","filter focus");
      for(const filter of ["Added","Preview"]){
        key("Right");
        await wait("document.activeElement.textContent.trim()==='"+filter+"'","keyboard filter "+filter);
        await snap(filter.toLowerCase());
      }
    }
    key("Escape");await wait("document.activeElement==="+q(".catalog-open"));
    await click("#settings-tab-usage");await wait(q(".usage-totals"));
    await snap("usage");
    await run(q(".usage-chart")+".scrollIntoView({block:'center'});void 0");
    await snap("chart");
    if (!before && width===1280 && theme==="light") {
      // Hold the GET open to test the real busy control and prevent a second dispatch.
      const refresh='.usage-page [aria-label="Refresh usage"]';
      await run(`const previousFetch=window.fetch;window.reads=0;window.fetch=(url,opts)=>{
        if(String(url).includes("stats?view=agents")){
          reads++;
          if(reads===1)return new Promise(resolve=>window.finish=()=>resolve(new Response("",{status:503})));
          return Response.json({models:[],charges:[]});
        }
        return previousFetch(url,opts);
      };void 0`);
      const size=()=>run("["+q(refresh)+".offsetWidth,"+q(refresh)+".offsetHeight]");
      const initial=await size();
      await click(refresh);
      await wait(q(refresh)+".matches('[aria-disabled=true][aria-busy=true]') && window.finish");
      await click(refresh);
      assert.deepEqual(await size(),initial);
      assert.equal(await run("window.reads"),1);
      await snap("busy");
      await run("window.finish();void 0");
      await wait(q(".usage-page")+".innerText.includes('Usage read failed')");
      await snap("failed");
      await click(refresh);
      await wait(q(".usage-page")+".innerText.includes('No token activity')");
      await snap("empty");
      // Facts and capability observations are distinct. Hide expired and non-confirming checks.
      await run(`const fetchUsage=window.fetch;
        window.fetch=async(url,opts)=>{
          const res=await fetchUsage(url,opts);
          if(!String(url).endsWith("/api/registry")) return res;
          const data=await res.json();
          const cli=data.accounts.find(a=>a.agent==="grok");
          cli.label="synthetic-cli-only";
          delete cli.readError;
          cli.facts=[{field:"plan",status:"resolved",value:"CLI-only plan"}];
          cli.checks=[{dimension:"entitlement",state:"confirmed",at:Date.now(),recheckAt:Date.now()+60000}];
          data.accounts.find(a=>a.agent==="claude").checks=[
            {dimension:"availability",state:"confirmed",at:Date.now(),recheckAt:Date.now()+60000},
            {dimension:"compatibility",state:"confirmed",at:Date.now(),recheckAt:Date.now()-1},
            {dimension:"qualification",state:"denied"},
            {dimension:"entitlement",state:"unknown"},
            {dimension:"planEligibility",state:"disputed"}
          ];
          return Response.json(data);
        }; void 0`);
      await click("#settings-tab-agents");
      await click(trigger);
      const shown=q(".agent-details[open]")+".innerText";
      await wait(shown+".includes('Provider offers this agent')");
      assert.doesNotMatch(await run(shown),/Version compatibility|Installation tested|Account access|Included in plan/);
      await snap("verified");
      key("Escape");await wait("document.activeElement==="+q(trigger));
      await click('.agent-nav [data-agent=grok]');
      const detailButton='[data-profile=grok] .details-open';
      await hover(detailButton,"build-hover");
      assert.ok(await run("Math.abs("+q(detailButton)+".closest('.ui-group-body').getBoundingClientRect().bottom-"+q(detailButton)+".getBoundingClientRect().bottom)<2"));
      await click(detailButton);
      await wait(shown+".includes('Reviewed setup account')");
      assert.doesNotMatch(await run(shown),/synthetic-cli-only|CLI-only plan|Account access|Verified capabilities/);
      await snap("build-account");
      key("Escape");await wait("!document.querySelector('dialog[open]')");
    }
    assert.deepEqual(await run("window.writes"),[]);
  }
};
