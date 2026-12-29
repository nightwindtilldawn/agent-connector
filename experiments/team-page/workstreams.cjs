// Run with capture.mjs --only room --room workstreams. All requests go to the private, synthetic engine.
module.exports = async ({ask,open,room,run,wait,check,shot,size,fits,click,type,button,field,says,row,item,radio,composer,sleep,THEMES}) => {
  const wide=[1440,900];
  // The one composer names its recipient. With no coordinator, all workstreams have nobody until the owner picks one.
  const nobody=()=>run(says("Choose one session",".team-compose"));
  // The Send button keeps the keyboard when it can't send: it says so with aria-disabled, and a press sends nothing.
  const sendable=()=>run(`(()=>{const b=${button("Send",".team-compose")};return Boolean(b)&&b.getAttribute("aria-disabled")!=="true"})()`);
  const pick=(name)=>`[...document.querySelectorAll("dialog[open] .team-pick .ui-list-row-main")].find((b)=>b.textContent.includes(${JSON.stringify(name)}))`;
  const all=async()=>{
    await click(row("All workstreams"));
    await wait(says("All Workstreams",".team-main h1"),"All Workstreams overview");
    check(await nobody(), "All workstreams must not choose a recipient by itself");
  };
  // A workstream's row in the list of all of them: the row is the button, and it is called by the workstream's name.
  const stream=(name)=>`[...document.querySelectorAll(".team-main .team-streams .ui-list-row-main")].find((b)=>b.querySelector(".ui-list-row-label")?.textContent.trim()===${JSON.stringify(name)})`;
  const enter=async(name)=>{
    await click(stream(name));
    await wait(says(name,".team-main h1"),name);
    await wait(composer,"workstream composer");
  };
  const picture=async (label,theme)=>{
    for(const at of [wide,[390,800]]) {
      await size(at);
      await sleep(180);
      const file=`workstreams-${label}-${theme}-${at[0]}x${at[1]}`;
      await fits(file);
      await shot(file);
    }
    await size(wide);
  };
  await open({web:"this",replies:true});
  const streams=await ask({step:"workstreams-begin"});
  await room();
  await click(button("Enable independent workstreams"));
  await click(button("Enable independent workstreams",".ui-confirm"));
  await wait(stream("Checkout"),"the three workstreams");
  check((await run(`document.querySelectorAll(".team-main .team-streams > .team-stream").length`))===3,"All workstreams isn't one row for each of the three");
  check((await run(`${stream("Checkout")}.title`))==="Open Checkout","A workstream's row doesn't say that it opens it");
  await enter("Checkout");
  await wait(says("Docs and reviews",".team-leader-menu"),"the original workstream leader");
  await type(composer,"Check this address.","draft");
  await click('document.querySelector(".team-leader-menu")');
  await click(item("Mobile"));
  await wait(says("Docs and reviews","dialog[open]"),"preview of affected designation");
  await shot("workstreams-leader-review-light-1440x900");
  await click(button("Appoint leader","dialog[open]"));
  await wait(says("Leader changed. Confirm the recipient again.",".team-compose"),"handover holds the draft");
  await wait(says("Mobile",".team-leader-menu"),"new workstream leader");
  check((await run(`${composer}.value`))==="Check this address.","The handover lost the draft");
  check(await run(says("Docs and reviews",".team-compose-to")),"The held draft was moved to the new leader by itself");
  check(!(await sendable()),"A draft for the earlier leader could be sent");
  // A press on it anyway sends nothing.
  await run(`(()=>{const original=window.fetch; window.early=0;window.fetch=(input,init={})=>{if(String(input).endsWith("/reply"))window.early++;return original(input,init)}})()`);
  await run(`${button("Send",".team-compose")}.click()`);
  await sleep(300);
  check((await run("window.early"))===0,"A press on Send delivered a held draft");
  await all();
  await enter("Mobile app");
  check((await run(`${composer}.value`))==="","A draft escaped its workstream");
  await all();
  await enter("Checkout");
  await wait(says("Leader changed. Confirm the recipient again.",".team-compose"),"the held draft is still held on return");
  await click(button("Change",".team-compose"));
  await wait(says("Your draft is saved.","dialog[open]"),"the picker says why and that the draft is kept");
  await shot("workstreams-recipient-again-light-1440x900");
  await click(pick("Mobile"));
  await wait(says("Mobile",".team-compose-to"),"the recipient the owner confirmed");
  check((await run(`${composer}.value`))==="Check this address.","Choosing the recipient lost the draft");
  check(await sendable(),"A confirmed recipient could not be sent to");
  await type(composer,"","clear the held draft");
  await click(button("Start a team run…",".team-compose"));
  await type(field("Goal","dialog[open]"),"Verify checkout taxes.","goal");
  await type(field("Turn limit","dialog[open]"),"12","limit");
  await click(button("Start run","dialog[open]"));
  await wait(says("The run started.",".team-talk"),"scoped start");
  const targets=await ask({step:"workstreams-plans",streams});
  await wait(says("Waiting for the tax fixture.",".team-side"),"checkout blocker");
  await all();
  for(const theme of THEMES) {
    await room("",theme);
    await wait(says("Waiting for the tax fixture.",".team-streams"),"overview blocker");
    for(const limit of [12,20,32]) check(await run(says(`of ${limit} turns left`,".team-streams")),`Missing budget ${limit}`);
    await picture("all",theme);
    await enter("Mobile app");
    await wait(says("Verify mobile sign in.",".team-talk"),"mobile goal");
    check(!(await run(says("tax fixture",".team-main"))),"Checkout blocker in mobile conversation");
    await picture("mobile",theme);
    await click(radio("What to show","Plan"));
    await wait(says("Check sign-in on mobile",".team-main"),"the independent proposal");
    check(!(await run(says("Check help links",".team-main"))),"Another proposal in mobile");
    await picture("plan",theme);
    await all();
  }
  await enter("Mobile app");
  await run(`(()=>{const original=window.fetch; window.posts=[];window.fetch=(input,init={})=>{if(String(input).endsWith("/reply"))window.posts.push(JSON.parse(init.body));return original(input,init)}})()`);
  await type(composer,"Tell me what is ready.","message for mobile");
  await click(button("Send",".team-compose"));
  await wait("window.posts.length===1","a single delivery");
  check((await run("JSON.stringify(window.posts[0].leading)"))===JSON.stringify(targets[1]),"The reply lost its exact scoped target");
  await click(button("Pause this run",".team-side"));
  await wait(says("This run is paused",".team-side"),"mobile paused");
  const state=async()=> (await ask({step:"workstreams-states",streams})).join();
  check(await state()==="running,paused,running","Pause affected another workstream");
  await click(button("Stop run",".team-side"));
  await click(button("Stop run",".team-side .ui-confirm"));
  await wait(says("Start a team run",".team-compose"),"mobile stopped");
  check(await state()==="running,ended,running","Stop affected another workstream");
  await all();
  await ask({step:"workstreams-quarantine",run:targets[1].run});
  await room();
  await click(button("View run history"));
  await wait(says("Check sign-in on mobile","dialog[open]"),"the historical plan after stop");
  // Check the real owner route can release uncertain work after a stop without reopening a run.
  await run(`(() => {
    const real=window.fetch;
    window.workerActions=[];
    window.fetch=(url,init)=>{
      if(!String(url).endsWith("/api/v1/workbench/team-workers"))return real(url,init);
      const body=JSON.parse(init.body);
      window.workerActions.push(body);
      return real(url,init);
    }
  })()`);
  await click('[...document.querySelectorAll("dialog[open] summary")].find((el)=>el.textContent.includes("Worker delegation"))');
  await wait(says("quarantined", "dialog[open]"), "historical worker duty");
  check(!(await run(button("Release worker duty","dialog[open]"))),"Worker release did not require confirmation");
  await shot("workstreams-ended-worker-light-1440x900");
  await click('document.querySelector("dialog[open] input[type=checkbox]")');
  await click(button("Release worker duty","dialog[open]"));
  await wait("window.workerActions.length===2","view and resolve exactly once");
  await wait(says("released","dialog[open]"),"duty released");
  const [view,resolve]=await run("window.workerActions");
  check(view.action==="view" && view.run===targets[1].run && resolve.run===view.run && resolve.action==="resolve" && resolve.id==="synthetic-request","Worker action lost the stopped run");
  await room();
  // Hold the detail read, leave for All and then release it. No stale composer or hidden target may survive.
  await run(`(() => {
    const real=window.fetch;
    window.scopeReads=0;
    window.fetch=(url,init)=>{
      if(String(url).includes("/runs?project=")) window.scopeReads++;
      return String(url).includes("/plans?run=")
        ? new Promise((resolve)=>{ window.releasePlan=()=>resolve(real(url,init)); }) : real(url,init)
    }
  })()`);
  await click(stream("Help pages"));
  await wait("typeof window.releasePlan==='function'","delayed plan read");
  check(!(await run(composer)),"The old recipient was left available while switching");
  await click(button("All workstreams"));
  await run("window.releasePlan()");
  await wait("window.scopeReads >= 2","read after the stale plan response");
  await wait(stream("Help pages"),"return to All after a delayed switch");
  check(await nobody(),"The delayed response restored a recipient");
  // Keep the binding fixed to exercise the UI guard independently of the engine's own consent checks.
  // No grant reaches the private engine. Its real worker view supplies the approved checkout task.
  await room();
  await enter("Checkout");
  await run(`(() => {
    const real=window.fetch;
    window.workerWrites=[];
    window.workerAgent="test:first";
    window.fetch=async(url,init)=>{
      if(!String(url).endsWith("/api/v1/workbench/team-workers"))return real(url,init);
      const body=JSON.parse(init.body);
      if(body.action!=="view"){
        window.workerWrites.push(body);
        return Response.json({error:"Synthetic grant intercepted"},{status:409});
      }
      const data=await (await real(url,init)).json();
      for(const task of data.tasks){
        task.binding="fixed-for-consent-check";
        task.agent=window.workerAgent;
        task.candidates=[{session:"test:spare",title:"Spare worker"}];
      }
      return Response.json(data);
    }
  })()`);
  const workers='[...document.querySelectorAll(".team-side summary")].find((el)=>el.textContent.includes("Worker delegation"))';
  const task=field("Approved task",".team-side");
  const box=(label)=>`[...document.querySelectorAll(".team-side label")].find((el)=>el.textContent.includes(${JSON.stringify(label)}))?.querySelector("input")`;
  const offer=box("Offer to Spare worker");
  const authorize=button("Authorize this task",".team-side");
  // One panel of each kind beside the run, however often the page was read again.
  check((await run(`[...document.querySelectorAll(".team-side summary")].filter((el)=>el.textContent.includes("Worker delegation")).length`))===1,"The worker panel is drawn more than once");
  await click(workers);
  await wait(task,"approved task");
  await type(task,await run(`${task}.options[1].value`),"checkout task");
  await click(offer);
  await click(box("Allow replacing test:first"));
  await wait(authorize,"consent for the first worker");
  await run('window.workerAgent="test:second"');
  await click(button("Refresh workers",".team-side"));
  const second=box("Allow replacing test:second");
  await wait(second,"refreshed replacement");
  const carried=await run(`${second}.checked`);
  check(!carried,"Replacement consent survived an assignment change");
  if(!(await run(`${offer}.checked`)))await click(offer);
  check(!(await run(`Boolean(${authorize})`)),"Replacement enabled before fresh consent");
  if(!carried)await click(second);
  await click(authorize);
  await wait("window.workerWrites.length===1","one intercepted authorization");
  const writes=await run("window.workerWrites");
  check(writes.length===1 && writes[0].action==="grant" && writes[0].replace==="test:second","Grant lost the replacement the owner checked");
  await all();

  // Reload to remove the intercepted response. Clear the synthetic reply hold and perform a real rollback.
  const pending=await ask({step:"workstreams-end"});
  await room();
  if(pending){
    await click(button("Resolve delivery…"));
    await click(button("I checked the client",".ui-confirm"));
    await wait(`!${says("Delivery status unknown",".team-main")}`,"held delivery resolved");
  }
  await click(button("Return to one run"));
  await click(button("Return to one run",".ui-confirm"));
  await wait(button("Enable independent workstreams"),"project returned to one run");
  await ask({step:"workstreams-rolled-back"});
  await room();
  await click(radio("What to show","Plan"));
  await wait(says("Ended runs (3)"),"three ended runs after rollback");
  await click(`[...document.querySelectorAll('[aria-label="Ended runs"] button')].find((b)=>b.parentElement.textContent.includes("Verify mobile sign in."))`);
  await wait(says("Check sign-in on mobile","dialog[open]"),"the plan after rollback");
  await click('[...document.querySelectorAll("dialog[open] summary")].find((el)=>el.textContent.includes("Worker delegation"))');
  await wait(says("released","dialog[open]"),"released duty after rollback");
  await shot("workstreams-rollback-light-1440x900");
};
