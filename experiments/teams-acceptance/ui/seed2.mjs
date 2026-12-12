// One more agent-side write while the preview engine runs: a completion proposal with a report on ds-troubleshooting,
// so that the owner's "Confirm done" button can be tried on a card that carries a report. No agent made this call.
//   node seed2.mjs <seed.json>   (run with the checkout as the working directory)
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
const src = (f) => import(pathToFileURL(join(process.cwd(), "src", f)).href);
const { openDb } = await src("db.ts");
const { AgentAccess } = await src("messaging/access.ts");
const { WorkClaims } = await src("working-claims.ts");
const { WorkingState } = await src("working-state.ts");
const { data, P, sessions } = JSON.parse(readFileSync(process.argv[2], "utf8"));
const db = openDb(join(data, "ledger.db"));
const claims = new WorkClaims(db, new WorkingState(db), { access: new AgentAccess(db), projectOf: (w) => (Object.values(P).includes(w) ? w : null) });
let n = 0;
const C = () => ({ principal: { kind: "agent-session", agent: "claude", sessionId: sessions.C, workspace: P.docs, evidence: [], trust: "corroborated" }, integration: "claude", request: `seed2-${++n}` });
const task = claims.view(C()).tasks.find((t) => t.id === "ds-troubleshooting");
const r = claims.report(C(), { claim: task.claim.id, note: "All five problems are written and the page is linked.", proposal: { revision: task.revision, evidence: [{ label: "Pull request", ref: "example/docs-site#88" }, { label: "Preview", ref: "preview build 311" }], report: { revision: task.revision, summary: "The troubleshooting page lists five problems with fixes and is linked from the install guide.", criteria: [{ index: 0, status: "met", evidence: [0, 1] }, { index: 1, status: "met", evidence: [0] }], verification: [{ what: "The docs link check", result: "passed" }] } } });
console.log(JSON.stringify({ ok: r.ok, code: r.code, refused: r.refused, proposal: !!r.proposal }));
db.close();
