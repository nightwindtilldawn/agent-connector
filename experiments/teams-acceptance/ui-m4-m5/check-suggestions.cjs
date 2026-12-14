// Runs only under check-parity.cjs --suggestions in a fresh --workspace --suggestions preview.
module.exports = async ({ owner, STREAMS, W, D, find, browser, says, check, nativeTheme, pause }) => {
  const group = async (fields) => owner(STREAMS, { expectedRevision: (await owner(STREAMS)).revision, ...fields });
  const task = (id, dependencies = []) => ({ id, title: "document change " + id, objective: "Generated only", acceptance: ["Read"], project: D, dependencies });
  await owner(W + "tasks", { action: "import", file: { schema: "tasks/1", tasks: [task("indexa"), task("indexb", ["indexa"])] } });
  const w = (await group({ action: "create", project: D, name: "Published docs" })).workstream;
  const keys = [];
  for (const id of ["ds-redirects", "ds-sitemap", "ds-troubleshooting"]) {
    const t = await find(id);
    if (id !== "ds-troubleshooting" && t.claim) await owner(W + "claims", { action: "revoke", claim: t.claim.id });
    keys.push({ project: D, id, createdAt: t.createdAt, expectedTaskRevision: t.revision });
  }
  await group({ action: "place-tasks", tasks: keys, workstream: w });
  const before = await owner(STREAMS);
  // Second paired window, with an independent simulated device archive.
  const second = await browser("archived");
  const archive = (page,hidden) => page.c((value)=>{
    const key="agent-connector.sidebar.v1";
    const prefs=JSON.parse(localStorage.getItem(key));
    const id="codex:019b8f3e-7c21-7a40-9d5e-3f6a1c2b4d76";
    if(value) prefs.sessions[id]={hidden:true};
    else delete prefs.sessions[id];
    localStorage.setItem(key,JSON.stringify(prefs));
  },hidden);
  await archive(second,true);
  await second.load();
  await second.wait(()=>!!document.querySelector(".archivedGroup .count"),"archive fixture applied");
  await second.project("docs-site");
  await second.click(".inspection button","Suggest grouping");
  await second.click("dialog[open] button","Find suggestions");
  await second.wait(says,"archived session withheld","No eligible historical sessions");
  await second.click("dialog[open] .orgForm>label input[type=checkbox]");
  await second.click("dialog[open] button","Find suggestions");
  await second.wait(says,"explicit inclusion retains device archive","Synthetic author · Archived");
  await second.choose("dialog[open] .suggestRow select",w);
  await second.click("dialog[open] button","Review selected changes");
  await second.wait(says,"another window has a preview","Apply selected changes");
  const b = await browser("suggestions");
  await b.project("docs-site");
  await b.click(".inspection button", "Suggest grouping");
  await b.click("dialog[open] button", "Find suggestions");
  await b.wait(says, "proposes a new group", "Create for");
  await b.wait(says, "lists historical sessions", "Historical sessions");
  await b.wait(says, "shows an actual target", "Published docs");
  await b.wait(() => !!document.querySelector("dialog[open] .suggestRow select"), "confirmed top level session eligible");
  await b.click("dialog[open] .suggestions input[type=checkbox]");
  await b.wait(says,"coverage shown before applying","1 of 1 shown have suggestions");
  await b.choose("dialog[open] .suggestRow select","automatic");
  await b.wait(says,"keep automatic is separate","1 proposal reviewed · 0 redirected · 1 kept automatic");
  await b.choose("dialog[open] .suggestRow select","g0");
  await b.wait(says,"explicit correction measured without writing","1 proposal reviewed · 1 redirected");
  await b.choose("dialog[open] .suggestRow select","");
  await b.wait(says,"clearing a choice removes it from reviewed","0 proposals reviewed · 0 redirected");
  check(before.revision === (await owner(STREAMS)).revision, "preview measurement wrote nothing");
  await b.choose("dialog[open] .suggestRow select", w);
  await b.wait(says, "preview counts", "1 new workstream · 1 pin");
  check(before.revision === (await owner(STREAMS)).revision, "selection made no writes");
  for (const theme of ["light", "dark"]) {
    nativeTheme.themeSource = theme;
    await pause(300);
    await b.capture("suggest-" + theme);
  }
  await b.click("dialog[open] button", "Review selected changes");
  await b.wait(says, "exact selection", "Apply selected changes");
  check(before.revision === (await owner(STREAMS)).revision, "engine preview rolled back");
  await archive(b,true);
  await b.click("dialog[open] button","Apply selected changes");
  await b.wait(says,"another tab archived the selection","Archive settings changed");
  check(before.revision===(await owner(STREAMS)).revision,"device archive change prevents confirmation");
  await archive(b,false);
  await b.click("dialog[open] button", "Apply selected changes");
  await b.wait(says, "owner changes recorded", "Recorded · batch");
  await second.wait(says,"other window sees stale confirmation","Refresh suggestions");
  check(await second.c(()=>[...document.querySelectorAll("dialog[open] button")].find(x=>x.innerText==="Apply selected changes")?.disabled),"stale changes disabled");
  const committed = await owner(STREAMS);
  check(committed.revision === before.revision + 1 && committed.sessions.some((c) => c.target.workstream === w), "one atomic grouping");
  await b.wait(says, "review measures explicit choice", "1 proposal reviewed · 0 redirected");
  await b.click("dialog[open] button", "Find suggestions");
  await b.wait(says, "undo available", "Undo previous grouping");
  await b.click("dialog[open] summary", "Undo previous grouping");
  await b.click("dialog[open] button", "Review batch");
  await b.wait(says, "undo open", "Preview undo");
  await b.click("dialog[open] .suggestions input[type=checkbox]");
  await b.click("dialog[open] button", "Preview undo");
  await b.wait(says, "undo separately confirmed", "Confirm undo");
  await b.click("dialog[open] button", "Confirm undo");
  await b.wait(says, "inverse receipt", "Recorded · batch");
  const reverted = await owner(STREAMS);
  check(reverted.revision === committed.revision + 1 && reverted.sessions.length === before.sessions.length, "prior Automatic choice restored");

  await b.click("dialog[open] button", "Find suggestions");
  await b.wait(says, "verified checkout suggested", "Git worktree suggestions");
  await b.click("dialog[open] summary", "Git worktree suggestions");
  await b.click("dialog[open] button", "Review binding");
  await b.wait(says, "separate binding dialog", "Bind a checkout");
  check((await owner(STREAMS)).revision === reverted.revision, "no automatic binding");
};
