// Operator-only repair for the first supervised, unscoped GPT mini request.
// No renderer or worker command. The owner supplies one isolated dashboard
// reading and authorizes the inspected binding. Never infer a token split.
import type { Db } from "../src/db.ts";
import { requestFingerprint, requireSync } from "../src/billing-requests.ts";
import { gatewayScope } from "../src/billing-statements.ts";
import { selectedModel } from "../src/api-routes/provider-models.ts";
import { microsPerCent, validTokens } from "../src/api-routes/pricing.ts";
import { AuditLog } from "../src/messaging/audit.ts";
import { readTransaction, writeTransaction } from "../src/transaction.ts";

const provider = "openai-api";
const model = selectedModel(provider, "gpt-5.4-mini-2026-03-17");
const legacy = "Turn failed. Usage uncertain. Budget remains on hold.";
const refuse = () => Error("No matching isolated GPT reservation.");
type Reading = { month: string; requests: number; tokens: number; displayedCents: number };

function inspect(db: Db, reading: Reading) {
  const { month, requests, tokens, displayedCents } = reading;
  if (
    !db.location() ||
    requests !== 1 ||
    !validTokens(tokens) ||
    tokens < 2 ||
    !Number.isSafeInteger(displayedCents) ||
    displayedCents <= 0 ||
    model.tariff !== "gpt-5.4-mini-2026-03-17-text-usd-v1" ||
    model.output !== 4500 ||
    model.input > model.output ||
    model.cached > model.output
  )
    throw refuse();
  const upperMicros = Math.ceil((tokens * model.output) / 1000);
  const budgetCents = Math.ceil(upperMicros / microsPerCent);
  if (displayedCents > budgetCents || upperMicros < (displayedCents - 0.5) * microsPerCent) throw refuse();
  const row = db
    .prepare(`SELECT t.id,t.month,t.opened,t.reserved,h.opened AS held,h.attempt,h.fingerprint,h.ceiling,g.scope,
     c.id AS turn,c.session,length(c.text) AS characters,p.account,s.account AS journal,
     c.prompt,c.text,
     (SELECT MIN(at) FROM audit_log WHERE subject=t.id AND action='billing-request' AND outcome='stopped') AS stopped
    FROM billing_tasks t JOIN billing_request_holds h ON h.task=t.id
    JOIN billing_gateway_prompts g ON g.task=t.id JOIN chat_turns c ON c.task=t.id
    JOIN chat_sessions s ON s.id=c.session JOIN chat_models m ON m.session=c.session
    JOIN gpt_profile p ON p.provider=t.provider AND p.account=json_extract(s.account,'$[0]')
    WHERE t.provider=? AND t.integration=t.provider AND t.source='api' AND t.mode='monitored'
      AND t.request_metered=1 AND t.stopping=1 AND t.charged IS NULL AND t.estimate=0
      AND t.reserved=25 AND t.stop_at=24 AND t.month=? AND h.ceiling=4 AND h.state='unresolved'
      AND g.completed IS NULL AND g.disputed=0 AND g.tariff=? AND m.model=?
      AND p.rehearsal=0 AND c.status='failed' AND c.notice=? AND length(c.text)>0
      AND (SELECT count(*) FROM billing_tasks)=1 AND (SELECT count(*) FROM billing_request_holds)=1
      AND (SELECT count(*) FROM chat_turns)=1 AND (SELECT count(*) FROM gpt_profile)=1
      AND NOT EXISTS(SELECT 1 FROM sqlite_schema WHERE name='preview_owner')
      AND NOT EXISTS(SELECT 1 FROM billing_gateway_usage) AND NOT EXISTS(SELECT 1 FROM chat_breakdown)
      AND NOT EXISTS(SELECT 1 FROM billing_gateway_statements) AND NOT EXISTS(SELECT 1 FROM chat_reporting_open)
      AND NOT EXISTS(SELECT 1 FROM audit_log WHERE action='gpt-dashboard-recovery')`)
    .get(provider, month, model.tariff, model.id, legacy);
  if (
    !row ||
    typeof row.account !== "string" ||
    row.account.startsWith("proj_") ||
    row.scope !== gatewayScope(provider, row.account) ||
    typeof row.turn !== "string" ||
    row.attempt !== requestFingerprint(row.turn) ||
    budgetCents > Number(row.ceiling) ||
    typeof row.stopped !== "number" ||
    row.stopped > Date.now() ||
    row.stopped < Number(row.held) ||
    Number(row.held) < Number(row.opened) ||
    new Date(Number(row.opened)).toISOString().slice(0, 7) !== month ||
    new Date(row.stopped).toISOString().slice(0, 7) !== month
  )
    throw refuse();
  const evidence = { source: "owner-dashboard", model: model.id, month, requests, tokens, displayedCents, upperMicros, budgetCents };
  // Bind the exact inspected transcript and session as well as the task.
  // Only the digest leaves this function. Never log or copy message content.
  const binding = requestFingerprint(JSON.stringify([row, evidence]));
  return { row, evidence, binding };
}

export function previewRecovery(db: Db, reading: Reading) {
  return readTransaction(db, () => {
    const { row, evidence, binding } = inspect(db, reading);
    return { binding, ...evidence, characters: row.characters, reservedCents: row.reserved, opened: row.opened };
  });
}

export function applyRecovery(db: Db, reading: Reading, expected: string) {
  requireSync(db);
  return writeTransaction(db, () => {
    const { row, evidence, binding } = inspect(db, reading);
    if (binding !== expected) throw refuse();
    const { tokens, displayedCents, upperMicros, budgetCents } = evidence;
    const once = (result: { changes: number | bigint }) => {
      if (result.changes !== 1) throw refuse();
    };
    // The local receipt identifies the dashboard evidence, never a provider
    // response ID. Keep charged NULL, the stopped task and the original attempt.
    const report = JSON.stringify(evidence);
    once(
      db
        .prepare(`UPDATE billing_request_holds SET state='reported',receipt=?,evidence=?,cents=?
     WHERE task=? AND attempt=? AND state='unresolved'`)
        .run("owner-dashboard:" + binding, requestFingerprint(report), budgetCents, row.id, row.attempt),
    );
    once(db.prepare("UPDATE billing_tasks SET estimate=?,observed=? WHERE id=? AND charged IS NULL AND stopping=1").run(budgetCents, row.stopped, row.id));
    once(
      db
        .prepare("UPDATE billing_gateway_prompts SET completed=?,micros=? WHERE task=? AND completed IS NULL AND disputed=0")
        .run(row.stopped, upperMicros, row.id),
    );
    const notice =
      "Hold reconciled from the OpenAI dashboard. One request, " +
      tokens +
      " total tokens, $" +
      (displayedCents / 100).toFixed(2) +
      " displayed. Input/output split unknown. Budget uses an upper estimate of $" +
      (upperMicros / 1e6).toFixed(6) +
      ". This reply stays out of follow-up context.";
    once(db.prepare("UPDATE chat_turns SET notice=? WHERE task=? AND status='failed' AND notice=?").run(notice, row.id, legacy));
    new AuditLog(db).record({ kind: "user" }, "gpt-dashboard-recovery", String(row.id), "provisional", report);
    if (!db.prepare("SELECT 1 FROM audit_log WHERE action='gpt-dashboard-recovery' AND subject=? AND reason=?").get(row.id, report)) throw refuse();
    return evidence;
  });
}
