// While the preview engine runs: the owner's offer of two tasks, and the offered session's request to accept one of
// them under Ask, written through the engine's own modules with a listing this script makes up. No agent made these
// calls. The running engine reads the same ledger; it ends such an offer at its next housekeeping pass (within a
// minute), because the made-up session isn't running: reload the page and act before then.
//   node offer.mjs <seed.json>   (run with the checkout as the working directory)
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
const src = (f) => import(pathToFileURL(join(process.cwd(), "src", f)).href);
const { openDb } = await src("db.ts");
const { AgentAccess } = await src("messaging/access.ts");
const { WorkClaims } = await src("working-claims.ts");
const { WorkingState } = await src("working-state.ts");
const { data, P } = JSON.parse(readFileSync(process.argv[2], "utf8"));
const db = openDb(join(data, "ledger.db"));
const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const folderOf = (sessionId) => (sessionId === id(15) ? P.docs : P.storefront);
const claims = new WorkClaims(db, new WorkingState(db), {
  access: new AgentAccess(db),
  projectOf: (w) => (Object.values(P).includes(w) ? w : null),
  sessionNow: async (p) => ({ workspace: folderOf(p.sessionId) }),
});
const revisionOf = (task) => claims.board().tasks.find((t) => t.id === task).revision;
const a = await claims.offer("sf-cart-cap", revisionOf("sf-cart-cap"), `claude:${id(1)}`);
const b = await claims.offer("ds-glossary", revisionOf("ds-glossary"), `claude:${id(15)}`);
const asked = await claims.claimTask({ principal: { kind: "agent-session", agent: "claude", sessionId: id(15), workspace: P.docs, evidence: [], trust: "corroborated" }, integration: "claude", request: `offer-${Date.now()}` }, { task: "ds-glossary", offer: b.offer });
console.log(JSON.stringify({ cart: a.state, glossary: b.state, request: asked.state ?? asked.code }));
db.close();
