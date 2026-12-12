// Writes what agents would have written, through the engine's own modules, while the private engine is stopped.
// No agent made these calls: each is the same function the agent tools call, given a caller this script names.
//   node seed.mjs <seed.json>      (run with the checkout as the working directory)
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const src = (f) => import(pathToFileURL(join(process.cwd(), "src", f)).href);
const { openDb } = await src("db.ts");
const { AgentAccess } = await src("messaging/access.ts");
const { WorkClaims } = await src("working-claims.ts");
const { WorkGuidelines } = await src("working-guidelines.ts");
const { WorkingState } = await src("working-state.ts");

const { data, P, sessions, codex } = JSON.parse(readFileSync(process.argv[2], "utf8"));
const db = openDb(join(data, "ledger.db"));
const ws = new WorkingState(db);
const access = new AgentAccess(db);
// A caller's workspace here is its project's id, so placement is the identity on the three projects.
const projectOf = (w) => (Object.values(P).includes(w) ? w : null);
const claims = new WorkClaims(db, ws, { access, projectOf, sessionNow: async (p) => ({ workspace: p.sessionId === sessions.A || p.sessionId === sessions.B ? P.storefront : P.docs }) });
const guidelines = new WorkGuidelines(db, { access, projectOf });

let n = 0;
const caller = (agent, sessionId, project, trust) => ({ principal: { kind: "agent-session", agent, sessionId, workspace: project, evidence: [], trust }, integration: agent, request: `seed-${++n}` });
const A = () => caller("claude", sessions.A, P.storefront, "corroborated");
const B = () => caller("claude", sessions.B, P.storefront, "corroborated");
const C = () => caller("claude", sessions.C, P.docs, "corroborated");
const K = () => caller("codex", codex, P.docs, "routing");
const must = (what, r) => { if (!r || r.ok === false) throw Error(what + ": " + JSON.stringify(r)); console.log("seed", what, r.state ?? "ok"); return r; };
const claim = (who, task) => must("claim " + task, claims.claim(who(), task)).claim;
const report = (who, what, args) => must("report " + what, claims.report(who(), args));
const revisionOf = (id) => claims.board().tasks.find((t) => t.id === id).revision;

// Each session lists its tasks and reads its guidelines, as a session does first.
for (const who of [A, B, C]) claims.view(who());
guidelines.serve(A());
guidelines.serve(B());

// Storefront (Allow): claims take effect at once.
const cart = claim(A, "sf-cart-cap");
report(A, "cart note", { claim: cart, note: "Read the cart module. The quantity is validated in two places; I'll put the cap in the shared validator.", progress: "in_progress" });
report(A, "cart progress report", {
  claim: cart,
  note: "The cap is enforced and configurable. Tests are half written.",
  report: { revision: revisionOf("sf-cart-cap"), summary: "The cap is enforced in the shared validator and read from each product's settings.", criteria: [{ index: 0, status: "met" }, { index: 1, status: "met" }, { index: 2, status: "in-progress" }], next: "Finish the tests for the message text, then propose completion." },
});

const rounding = claim(B, "sf-rounding");
report(B, "rounding proposal", {
  claim: rounding,
  note: "Rounding moved to the final total. Proposing completion.",
  proposal: {
    revision: revisionOf("sf-rounding"),
    evidence: [{ label: "Pull request", ref: "example/storefront#412" }, { label: "Test run", ref: "ci run 9031" }, { label: "Tax report diff", ref: "reports/tax-2026-11.diff" }],
    report: {
      revision: revisionOf("sf-rounding"),
      summary: "Totals now round half-up once, on the final total.",
      criteria: [
        { index: 0, status: "met", evidence: [0, 1], note: "Covered by 14 new cases, including the .005 boundary." },
        { index: 1, status: "met", evidence: [0] },
        { index: 2, status: "not-applicable", reason: "The tax report is computed from line items, which this change does not touch." },
      ],
      verification: [{ what: "npm test -- checkout", result: "passed" }, { what: "The nightly reconciliation job", result: "not-run" }, { what: "npm run lint", result: "failed" }],
      limitations: "Lint fails on a file this change does not touch. Not checked with currencies that have no minor unit.",
    },
  },
});

const shipping = claim(A, "sf-shipping");
report(A, "shipping progress report", {
  claim: shipping,
  note: "New rates are loaded behind a date check.",
  report: { revision: revisionOf("sf-shipping"), summary: "New orders use the new table.", criteria: [{ index: 0, status: "met" }, { index: 1, status: "in-progress" }], next: "Keep the old table for earlier orders." },
});
// The owner then edits the task: the claim stays, and the report above is against the earlier revision.
const shippingTask = claims.board().tasks.find((t) => t.id === "sf-shipping");
const { id, title, objective, acceptance, assignee, dependencies, status, blocker, evidence, project } = shippingTask;
ws.update({ id, title: "Refresh the shipping-rate table (carrier's January rates)", objective, acceptance: [...acceptance, "The rate change date is configurable"], assignee, dependencies, status, blocker, evidence, project }, shippingTask.revision);
console.log("seed owner edit sf-shipping revision", revisionOf("sf-shipping"));

const email = claim(B, "sf-email");
const emailProposal = report(B, "email proposal", {
  claim: email,
  proposal: {
    revision: revisionOf("sf-email"),
    evidence: [{ label: "Pull request", ref: "example/storefront#409" }, { label: "Test run", ref: "ci run 9017" }],
    report: {
      revision: revisionOf("sf-email"),
      summary: "One confirmation email per paid order, retried up to three times.",
      criteria: [{ index: 0, status: "met", evidence: [0, 1] }, { index: 1, status: "met", evidence: [0] }, { index: 2, status: "met", evidence: [1], note: "Retries back off 1, 5 and 30 minutes." }],
      verification: [{ what: "npm test -- mail", result: "passed" }],
    },
  },
});
const pending = claims.board();
const proposalId = emailProposal.proposal ?? (pending.proposals ?? []).find((p) => p.task === "sf-email")?.id;
console.log("seed owner confirms sf-email", JSON.stringify(claims.decideProposal(proposalId, true).state));

const translate = claim(B, "sf-translate");
report(B, "translation blocked", {
  claim: translate,
  note: "The strings are extracted. I can't go on without the approved copy.",
  progress: "blocked",
  blocker: "Waiting for the approved French copy from marketing.",
  report: { revision: revisionOf("sf-translate"), summary: "Strings are extracted and keyed; no French text yet.", criteria: [{ index: 1, status: "met" }], next: "Fill in the French text once the copy arrives." },
});

// Docs site (Ask): a claim waits for the owner. One is approved here, one is left for the owner to decide.
const asked = must("ask ds-troubleshooting", claims.claim(C(), "ds-troubleshooting"));
console.log("seed owner approves", JSON.stringify(await claims.decideRequest(asked.request, true)));
const held = claims.view(C()).tasks.find((t) => t.id === "ds-troubleshooting").claim.id;
report(C, "troubleshooting progress report", { claim: held, note: "Three of the five problems are written up.", report: { revision: revisionOf("ds-troubleshooting"), summary: "Three problems are written, with fixes.", criteria: [{ index: 0, status: "in-progress" }], next: "Write the remaining two and add the link." } });
must("ask ds-links", claims.claim(C(), "ds-links"));
guidelines.serve(C());

// A session of another agent, named here only: no such Codex thread exists. Its identity level is routing, so the
// leader role it is given can't be used.
console.log("seed designate codex", JSON.stringify(await claims.designate(P.docs, "codex:" + codex, "leader")));
claims.view(K());
db.close();
console.log("seed done");
