// While the preview engine runs: the owner's offer of two tasks, and the offered session's request to accept one of
// them under Ask, written through the engine's own modules with a listing this script makes up. No agent made these
// calls. The running engine reads the same ledger; it ends such an offer at its next housekeeping pass (within a
// minute), because the made-up session isn't running: reload the page and act before then.
//   node offer.mjs <seed.json>   (run with the checkout as the working directory)
// With --workspace the second task is offered to, and asked for by, the synthetic parent session preview.mjs writes: the
// Workbench lists it, and it isn't running either (check-parity.cjs).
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
// The running engine writes to the same ledger: wait for it rather than fail.
db.exec("PRAGMA busy_timeout = 5000");
const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const reader = process.argv.includes("--workspace")
  ? { agent: "codex", sessionId: "019b8f3e-7c21-7a40-9d5e-3f6a1c2b4d74", trust: "routing" }
  : { agent: "claude", sessionId: id(15), trust: "corroborated" };
const folderOf = (sessionId) => (sessionId === reader.sessionId ? P.docs : P.storefront);
const claims = new WorkClaims(db, new WorkingState(db), {
  access: new AgentAccess(db),
  projectOf: (w) => (Object.values(P).includes(w) ? w : null),
  sessionNow: async (p) => ({ workspace: folderOf(p.sessionId) }),
});
const revisionOf = (task) => claims.board().tasks.find((t) => t.id === task).revision;
const a = await claims.offer("sf-cart-cap", revisionOf("sf-cart-cap"), `claude:${id(1)}`);
const b = await claims.offer("ds-glossary", revisionOf("ds-glossary"), `${reader.agent}:${reader.sessionId}`);
const asked = await claims.claimTask({ principal: { kind: "agent-session", ...reader, workspace: P.docs, evidence: [] }, integration: reader.agent, request: `offer-${Date.now()}` }, { task: "ds-glossary", offer: b.offer });
console.log(JSON.stringify({ cart: a.state, glossary: b.state, request: asked.state ?? asked.code }));
db.close();
