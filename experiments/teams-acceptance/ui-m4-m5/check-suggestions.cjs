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
  const b = await browser("suggestions");
  await b.project("docs-site");
  await b.click(".inspection button", "Suggest grouping");
  await b.click("dialog[open] button", "Find suggestions");
  await b.wait(says, "proposes a new group", "Create for");
  await b.wait(says, "lists historical sessions", "Historical sessions");
  await b.wait(says, "shows an actual target", "Published docs");
  await b.wait(() => !!document.querySelector("dialog[open] .suggestRow select"), "confirmed top level session eligible");
  await b.click("dialog[open] .suggestions input[type=checkbox]");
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
  await b.click("dialog[open] button", "Apply selected changes");
  await b.wait(says, "owner changes recorded", "Recorded · batch");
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
