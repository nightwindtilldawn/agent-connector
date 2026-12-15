// Writes what agents, and some owner decisions, would have written for milestones 4 and 5, through the engine's own
// modules, while the private engine is stopped. No agent made these calls and no model was called: each is the same
// function the agent tools or the owner's routes call, given a caller this script names. Every session key is made up.
//   node seed.mjs <seed.json>      (run with the checkout as the working directory)
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const src = (f) => import(pathToFileURL(join(process.cwd(), "src", f)).href);
const { openDb } = await src("db.ts");
const { AgentAccess } = await src("messaging/access.ts");
const { Contact } = await src("messaging/contact.ts");
const { Exchanges } = await src("messaging/exchanges.ts");
const { Journal } = await src("messaging/journal.ts");
const { DEFAULT_POLICY } = await src("messaging/policy.ts");
const { Projects } = await src("messaging/projects.ts");
const { WorkClaims } = await src("working-claims.ts");
const { WorkingState } = await src("working-state.ts");

const { data, P } = JSON.parse(readFileSync(process.argv[2], "utf8"));
const db = openDb(join(data, "ledger.db"));
const ws = new WorkingState(db);
const access = new AgentAccess(db);
const projects = new Projects(db);
// Made-up sessions: four that would work in the storefront repository, and four in the docs one (one of them Codex).
const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const S = { cart: id(1), checkout: id(2), lead: id(3), reviewer: id(4) };
const D = { links: id(11), pages: id(12), reviewer: id(13), faq: id(15) };
const codex = "019b8f3e-7c21-7a40-9d5e-3f6a1c2b4d70";
const workspace = process.argv.includes("--workspace");
const parent = "019b8f3e-7c21-7a40-9d5e-3f6a1c2b4d74";
const author = parent.slice(0, -1) + "6";
const inDocs = new Set([...Object.values(D), codex, parent, author]);
const unlisted = new Set();
const folderOf = (sessionId) => (inDocs.has(sessionId) ? P.docs : P.storefront);
// A project's id is its folder, so a session whose folder is the project's is placed in it.
const projectOf = (w) => (Object.values(P).includes(w) ? w : null);
const contact = new Contact({
  integrations: { participation: () => ({ ok: true }) },
  records: { projects, access, exchanges: new Exchanges(db), journal: new Journal(db) },
  policy: () => ({ ...DEFAULT_POLICY, enabled: true }),
});
const {nativeRoot}=await src("native-start.ts");
 const claims = new WorkClaims(db, ws, {
  scopeIdentity:project=>nativeRoot(projects,project),
  scopeProject:projectOf,
  access,
  projectOf,
  sessionNow: async (p) => unlisted.has(p.sessionId) ? null : ({ workspace: folderOf(p.sessionId) }),
  contact,
  related: () => "none",
});

let n = 0;
const caller = (agent, sessionId, trust = "corroborated") => ({
  principal: { kind: "agent-session", agent, sessionId, workspace: folderOf(sessionId), evidence: [], trust },
  integration: agent,
  request: `seed45-${++n}`,
});
const claude = (sessionId) => () => caller("claude", sessionId);
const K = () => caller("codex", codex, "routing");
const key = (sessionId, agent = "claude") => `${agent}:${sessionId}`;
const must = (what, r) => {
  if (!r || r.ok === false) throw Error(what + ": " + JSON.stringify(r));
  console.log("seed", what, r.state ?? "ok");
  return r;
};
const revisionOf = (task) => claims.board().tasks.find((t) => t.id === task).revision;
const report = (who, what, args) => must("report " + what, claims.report(who(), args));
const completion = (task, summary, criteria) => ({
  revision: revisionOf(task),
  evidence: [{ label: "Pull request", ref: `example/${task}#1` }, { label: "Test run", ref: "ci run 1" }],
  report: { revision: revisionOf(task), summary, criteria, verification: [{ what: "npm test", result: "passed" }] },
});
const met = (count) => Array.from({ length: count }, (_, index) => ({ index, status: "met", evidence: [0] }));
const designate = async (project, session, role) => (await claims.designate(project, session, role)).designation;
const take = (who, designation, proposal) => must("take review", claims.review(who(), { designation, proposal })).review;
const verdict = (who, review, given, findings = [], summary) => must(`verdict ${given}`, claims.review(who(), { review, verdict: given, findings, summary }));

// ---- Storefront: Allow, and designated sessions may offer ----
claims.setSettings(P.storefront, { offers: "designated" });
const lead = await designate(P.storefront, key(S.lead), "leader");
const sfReviewer = await designate(P.storefront, key(S.reviewer), "reviewer");
for (const s of Object.values(S)) claims.view(claude(s)());

// The owner's offer: pending, and it reserves the task for that session.
console.log("seed owner offers sf-cart-cap", JSON.stringify(await claims.offer("sf-cart-cap", revisionOf("sf-cart-cap"), key(S.cart))));
// The leader's offers to sessions it has no approved contact with: held for the owner, reserving nothing.
const assign = async (task, to) => must(`leader offers ${task}`, await claims.assignTask(claude(S.lead)(), { designation: lead, task, revision: revisionOf(task), to }));
await assign("sf-shipping", key(S.cart));
await assign("sf-email", key(S.checkout));
// One the leader made and then withdrew, and one the offered session declined.
const withdrawn = await assign("sf-search", key(S.checkout));
must("leader withdraws", await claims.assignTask(claude(S.lead)(), { designation: lead, withdraw: withdrawn.offer }));
const declined = await claims.offer("sf-returns-doc", revisionOf("sf-returns-doc"), key(S.checkout));
must("offered session declines", claims.release(claude(S.checkout)(), { offer: declined.offer }));

// A claim with a proposal that a reviewer approved. This project's acceptance is the owner's alone.
const rounding = must("claim sf-rounding", claims.claim(claude(S.checkout)(), "sf-rounding")).claim;
const roundingProposal = report(claude(S.checkout), "rounding proposal", {
  claim: rounding,
  note: "Rounding moved to the final total. Proposing completion.",
  proposal: completion("sf-rounding", "Totals now round half-up once, on the final total.", met(2)),
}).proposal;
verdict(claude(S.reviewer), take(claude(S.reviewer), sfReviewer, roundingProposal), "approved", [{ blocking: false, text: "Consider a test for currencies without a minor unit.", criterion: 0 }], "Both criteria are covered by the tests named.");

// A structured blocker: this task waits on another.
const translate = must("claim sf-translate", claims.claim(claude(S.cart)(), "sf-translate")).claim;
report(claude(S.cart), "blocked on rounding", { claim: translate, note: "The totals line can't be translated until its format is final.", progress: "blocked", blocker: "Waiting for the totals format.", blockedOn: "sf-rounding" });

// ---- Docs site: Ask, and the owner's confirmation needs an approving review ----
claims.setSettings(P.docs, { acceptance: "owner-after-review" });
const dsReviewer = await designate(P.docs, key(D.reviewer), "reviewer");
const codexReviewer = await designate(P.docs, key(codex, "codex"), "reviewer");
for (const s of Object.values(D)) claims.view(claude(s)());
claims.view(K());
/** Under Ask a claim waits for the owner: the request is made, and approved here as the owner would. */
const held = async (who, task, offer) => {
  const asked = must(`request ${task}`, await claims.claimTask(who(), { task, ...(offer && { offer }) }));
  const decided = await claims.decideRequest(asked.request, true);
  if (!decided.claim) throw Error(`approve ${task}: ${JSON.stringify(decided)}`);
  return decided.claim;
};

// ds-links: an approved first proposal, an owner edit, then a second proposal with a counting verdict that requests
// changes and an advisory approval from a routing-level Codex session.
const links = await held(claude(D.links), "ds-links");
const first = report(claude(D.links), "links first proposal", { claim: links, note: "All links fixed.", proposal: completion("ds-links", "Every link in the install guide resolves.", met(2)) }).proposal;
verdict(claude(D.reviewer), take(claude(D.reviewer), dsReviewer, first), "approved", workspace ? [{ blocking: false, text: "Checked the original criterion.", criterion: 0 }] : [], "Checked the link report.");
const linksTask = ws.task("ds-links");
ws.update({ id: linksTask.id, title: linksTask.title, objective: linksTask.objective, acceptance: [...(workspace ? ["Install guide links resolve", linksTask.acceptance[1]] : linksTask.acceptance), "External links are checked weekly"], assignee: linksTask.assignee, dependencies: linksTask.dependencies, status: linksTask.status, blocker: linksTask.blocker, evidence: linksTask.evidence, project: linksTask.project }, linksTask.revision);
console.log("seed owner edits ds-links: revision", revisionOf("ds-links"));
const second = report(claude(D.links), "links second proposal", { claim: links, note: "Weekly check added.", proposal: completion("ds-links", "Links resolve, and a weekly job checks the external ones.", met(3)) }).proposal;
verdict(claude(D.reviewer), take(claude(D.reviewer), dsReviewer, second), "changes-requested", [
  { blocking: true, text: "The weekly job is defined but not scheduled: the workflow has no trigger.", criterion: 2 },
  { blocking: false, text: "The link report could be attached as evidence." },
], "Two criteria are met. The third isn't yet.");
verdict(K, take(K, codexReviewer, second), "approved", [], "The links I sampled resolve.");

// ds-troubleshooting: a proposal with a counting approval, ready for the owner's confirmation.
const pagesClaim = await held(claude(D.pages), "ds-troubleshooting");
const trouble = report(claude(D.pages), "troubleshooting proposal", { claim: pagesClaim, note: "All five problems are written and the page is linked.", proposal: completion("ds-troubleshooting", "The page lists five problems with their fixes and is linked from the install guide.", met(2)) }).proposal;
verdict(claude(D.reviewer), take(claude(D.reviewer), dsReviewer, trouble), "approved", [{ blocking: false, text: "Problem 4 could link to the proxy settings page.", criterion: 0 }], "Read the page against both criteria.");

// ds-style: a proposal a reviewer has taken and not yet decided.
const style = await held(claude(D.pages), "ds-style");
const styleProposal = report(claude(D.pages), "style proposal", { claim: style, note: "Headings and samples updated.", proposal: completion("ds-style", "Reference pages follow the style guide.", met(2)) }).proposal;
take(claude(D.reviewer), dsReviewer, styleProposal);

// ds-faq: a proposal nobody has reviewed.
const faq = await held(claude(D.faq), "ds-faq");
report(claude(D.faq), "faq proposal", { claim: faq, note: "Ten answers written.", proposal: completion("ds-faq", "The ten most common questions are answered.", met(1)) });

// ds-glossary: the owner's offer, which the offered session accepted. Under Ask its request waits for the owner.
// The Workbench lists the synthetic parent, so the reservation has a name there. No Codex has that session open: the
// running engine ends the offer, and the request bound to it, at its first housekeeping pass (within a minute).
const glossary = await claims.offer("ds-glossary", revisionOf("ds-glossary"), workspace ? key(parent, "codex") : key(D.faq));
must("offered session asks to accept", await claims.claimTask(workspace ? caller("codex", parent) : claude(D.faq)(), { task: "ds-glossary", offer: glossary.offer }));

// Workspace-only synthetic confirmation followed by a Done edit with separate owner evidence.
if (workspace) {
  // A first contact that fails the eligibility recheck. No offer remains open for this task.
  const refused = await assign("sf-search", key(S.cart));
  unlisted.add(S.cart);
  const result = await claims.decideOffer(refused.offer, true);
  unlisted.delete(S.cart);
  if (result.state !== "ended" || result.reason !== "ineligible") throw Error(JSON.stringify(result));

  const id = "sf-returns-doc";
  const claim = must("claim returns", claims.claim(claude(S.lead)(), id)).claim;
  const proposal = report(claude(S.lead), "returns", { claim, proposal: completion(id, "Refunds and exchanges documented.", met(1)) }).proposal;
  if (claims.decideProposal(proposal, true).state !== "confirmed") throw Error("Expected synthetic confirmation");
  const { schema, revision, createdAt, updatedAt, ...record } = ws.task(id);
  ws.update({ ...record, title: "Support documentation", acceptance: ["Updated owner criterion"], evidence: [{ label: "Owner record", ref: "example/guide" }] }, revision);

  // One listed session in mixed roles: it holds two claims in a workstream where it also gave an earlier verdict.
  const A = () => caller("codex", author);
  claims.view(A());
  await held(A, "ds-redirects");
  await held(A, "ds-sitemap");
  verdict(A, take(A, await designate(P.docs, key(author, "codex"), "reviewer"), trouble), "approved", [], "Read the page as a second reviewer.");
}
const board = claims.board();
console.log("seeded", JSON.stringify({ tasks: board.tasks.length, designations: board.designations.filter((d) => d.state === "live").length, offers: db.prepare("SELECT state, count(*) AS n FROM work_offers GROUP BY state").all(), reviews: db.prepare("SELECT state, count(*) AS n FROM work_reviews GROUP BY state").all() }));
if(workspace&&process.argv.includes("--roles")){
   // Synthetic listing is available only during seeding. A closed session must
   // not be offered as a live candidate once the actual preview starts.
   const {Workstreams}=await src("workstreams.ts");
   const streams=new Workstreams(db,{projects,sessions:()=>"unknown"});
   const created=streams.apply({action:"create",project:P.docs,name:"Role exercise",expectedRevision:streams.snapshot().revision});
   const scope=created.workstream;
   const preview=claims.previewScope({kind:"grant",project:P.docs,scope,session:"codex:"+parent,role:"reviewer"});
   await claims.applyScope(preview.token);
 }
 db.close();
