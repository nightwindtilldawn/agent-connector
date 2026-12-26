// Run with capture.mjs --only room --room workstreams. All requests go to the private, synthetic engine.
module.exports = async ({ask,open,room,run,wait,check,shot,size,fits,click,type,button,labelled,field,says,row,item,radio,composer,sleep,THEMES}) => {
  const wide=[1440,900];
  const all=async()=>{
    await click(row("All workstreams"));
    await wait(says("All Workstreams",".team-main h1"),"All Workstreams overview");
    check(!(await run(composer)), "All workstreams must not choose a recipient");
  };
  const enter=async(name)=>{
    await click(labelled("Open "+name));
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
  await wait(labelled("Open Checkout"),"the three workstreams");
  await enter("Checkout");
  await wait(says("Docs and reviews",".team-leader-menu"),"the original workstream leader");
  await type(composer,"Check this address.","draft");
  await click('document.querySelector(".team-leader-menu")');
  await click(item("Mobile"));
  await wait(says("Docs and reviews","dialog[open]"),"preview of affected designation");
  await shot("workstreams-leader-review-light-1440x900");
  await click(button("Appoint leader","dialog[open]"));
  await wait(button("Use this recipient"),"handover holds the draft");
  await wait(says("Mobile",".team-leader-menu"),"new workstream leader");
  await all();
  await enter("Mobile app");
  check((await run(`${composer}.value`))==="","A draft escaped its workstream");
  await all();
  await enter("Checkout");
  await click(button("Use this recipient"));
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
  await click(button("Message leader",".team-compose"));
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
  await click(button("View run history"));
  await wait(says("Check sign-in on mobile","dialog[open]"),"the historical plan after stop");
};
