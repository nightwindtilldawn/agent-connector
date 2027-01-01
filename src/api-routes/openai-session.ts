// Windows desktop worker only. Bind a session to one disabled vault entry
// and its exact setup revision. Never enable the entry, even temporarily.
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { accountBinding, accountFile, protect } from "./account-protection.ts";
import { validLimits, validInferenceKey, type OpenGPT, type OpenClaude } from "./provider-catalog.ts";
import type { Account, Accounts, KeyPurpose } from "./accounts.ts";

const refused = () => Error("OpenAI session unavailable.");
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
export type GPTSession = ReturnType<typeof openAISession>;
export function openAISession(directory: string, input: OpenGPT, rehearsal = false) {
  if (input.action !== "open-gpt") throw refused();
  return desktopSession(directory, input, rehearsal);
}
export function openClaudeSession(directory: string, input: OpenClaude, rehearsal = false) {
  if (input.action !== "open-claude") throw refused();
  return desktopSession(directory, input, rehearsal);
}
function desktopSession(directory: string, input: OpenGPT | OpenClaude, rehearsal: boolean) {
  const claude = input.action === "open-claude";
  const provider = claude ? "claude-agent" : "openai-api";
  if (typeof input.revision !== "string" || Object.keys(input).some((k) => !["action", "revision", "project", "admin"].includes(k))) throw refused();
  const project = input.project;
  if (project !== undefined && (typeof project !== "string" || !(claude ? /^wrkspc_[A-Za-z0-9]{1,96}$/ : /^proj_[A-Za-z0-9_-]{1,100}$/).test(project)))
    throw refused();
  let admin = input.admin;
  if (admin !== undefined && (!project || typeof admin !== "string" || !(claude ? /^sk-ant-admin[!-~]{8,4084}$/ : /^sk-admin-[!-~]{8,4000}$/).test(admin)))
    throw refused();
  const db = new DatabaseSync(accountFile(directory), { readOnly: true });
  try {
    const rows = db
      .prepare(`SELECT a.id,a.revision,a.inferenceDigest,l.monthly,l.prompt,l.stop FROM accounts a
      JOIN api_limits l ON a.provider=l.provider WHERE a.provider=? AND a.enabled=0 AND a.reporting IS NULL AND l.revision=?`)
      .all(provider, input.revision);
    const row = rows[0];
    if (
      rows.length !== 1 ||
      typeof row.id !== "string" ||
      typeof row.revision !== "string" ||
      typeof row.inferenceDigest !== "string" ||
      (admin && digest(admin) === row.inferenceDigest)
    )
      throw refused();
    const limits = { monthlyCents: Number(row.monthly), taskCents: Number(row.prompt), stopPercent: Number(row.stop) };
    if (!validLimits(limits) || !limits.taskCents) throw refused();
    const account: Account = Object.freeze({
      id: project ?? row.id,
      revision: row.revision,
      enabled: false,
      provider,
      label: claude ? "Claude Agent" : "GPT",
      reporting: !!admin,
    });
    const revision = input.revision;
    const binding = accountBinding(provider, row.id, "inference");
    function current(lease: Account) {
      return (
        lease === account &&
        db.isOpen &&
        !!db
          .prepare(`SELECT 1 FROM accounts a JOIN api_limits l ON a.provider=l.provider
        WHERE a.provider=? AND a.id=? AND a.revision=? AND a.enabled=0 AND a.inferenceDigest=? AND l.revision=?
        AND l.monthly=? AND l.prompt=? AND l.stop=?`)
          .get(provider, row.id, row.revision, row.inferenceDigest, revision, row.monthly, row.prompt, row.stop)
      );
    }
    function withKey<T>(lease: Account, purpose: KeyPurpose, send: (key: string) => T): T {
      if (!current(lease)) throw refused();
      if (purpose === "reporting" && admin) return send(admin);
      if (purpose !== "inference") throw refused();
      const data = db.prepare("SELECT inference FROM accounts WHERE id=? AND revision=? AND enabled=0").get(row.id, row.revision);
      if (typeof data?.inference !== "string") throw refused();
      const token = protect("open", binding, data.inference);
      if (
        !validInferenceKey(provider, token) ||
        digest(token) !== row.inferenceDigest ||
        !current(lease) ||
        (claude ? rehearsal !== token.startsWith("sk-ant-synthetic-") : rehearsal ? !token.startsWith("synthetic-") : !/^sk-(?!admin-|ant-)/.test(token))
      )
        throw refused();
      return send(token);
    }
    const store: Pick<Accounts, "current" | "withKey" | "close"> = {
      current,
      withKey,
      close() {
        admin = undefined;
        if (db.isOpen) db.close();
      },
    };
    return { store, account, limits, project, rehearsal };
  } catch {
    db.close();
    throw refused();
  }
}
