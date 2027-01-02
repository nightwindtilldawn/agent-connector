import { randomUUID } from "node:crypto";
import type { Db } from "../db.ts";
import { writeTransaction, readTransaction } from "../transaction.ts";
import type { Accounts } from "./accounts.ts";
import { setupProviders, validLimits, validInferenceKey, type ApiSetupView, type ApiSetupAction } from "./provider-catalog.ts";

const refused = () => Error("API setup unavailable. Reopen settings and check the key and limits.");

// The same vault transaction binds the disabled key and spending preferences.
// A setup revision grants no engine permission, even for an existing account.
export function setupController(db: Db, store: Accounts, digest: (key: string) => string) {
  db.exec(`CREATE TABLE IF NOT EXISTS api_limits (
    provider TEXT PRIMARY KEY, revision TEXT NOT NULL, monthly INTEGER NOT NULL,
    prompt INTEGER NOT NULL, stop INTEGER NOT NULL
  ) STRICT`);
  writeTransaction(db, () => {
    // Only a freshly initialized revision qualifies for the offline sample.
    // Existing zero limits may be deliberate, even after key removal.
    db.exec("CREATE TABLE IF NOT EXISTS api_initial_limits(provider TEXT PRIMARY KEY,revision TEXT NOT NULL) STRICT");
    for (const { id } of setupProviders) {
      const revision = randomUUID();
      if (db.prepare("INSERT OR IGNORE INTO api_limits VALUES (?,?,0,0,99)").run(id, revision).changes)
        db.prepare("INSERT OR REPLACE INTO api_initial_limits VALUES (?,?)").run(id, revision);
    }
  });

  function inspect(id: unknown) {
    const p = setupProviders.find((p) => p.id === id);
    if (!p) throw refused();
    const row = db.prepare("SELECT * FROM api_limits WHERE provider=?").get(p.id);
    const matches = store.list().filter((a) => a.provider === p.id);
    const account = matches[0];
    if (!row || typeof row.revision !== "string" || matches.length > 1 || account?.enabled || account?.reporting) throw refused();
    const view: ApiSetupView = {
      provider: p.id,
      revision: row.revision,
      saved: !!account,
      sampleBudget: !account && row.monthly === 0 && !!db.prepare("SELECT 1 FROM api_initial_limits WHERE provider=? AND revision=?").get(p.id, row.revision),
      monthlyCents: Number(row.monthly),
      taskCents: Number(row.prompt),
      stopPercent: Number(row.stop),
    };
    if (!validLimits(view)) throw refused();
    return { p, account, view };
  }
  function change(provider: unknown, body: unknown) {
    try {
      return writeTransaction(db, () => {
        const { p, account, view } = inspect(provider);
        const input = body as ApiSetupAction;
        if (!input || typeof input !== "object" || Array.isArray(input) || input.provider !== p.id || input.revision !== view.revision) throw refused();
        const exact = (...keys: string[]) =>
          Object.keys(input).length === keys.length + 3 && ["provider", "action", "revision", ...keys].every((k) => Object.hasOwn(input, k));
        const revision = randomUUID();
        if (input.action === "remove" && exact() && account) {
          store.remove(account.id);
          db.prepare("UPDATE api_limits SET revision=? WHERE provider=?").run(revision, p.id);
        } else if (
          input.action === "save" &&
          validLimits(input) &&
          exact("monthlyCents", "taskCents", "stopPercent", ...(input.key === undefined ? [] : ["key"]))
        ) {
          if (input.key !== undefined) {
            if (!validInferenceKey(p.id, input.key)) throw refused();
            const hash = digest(input.key);
            if (db.prepare("SELECT 1 FROM accounts WHERE inferenceDigest=? OR reportingDigest=?").get(hash, hash)) throw refused();
            if (account) store.rotate(account.id, "inference", input.key);
            else store.add({ provider: p.id, label: p.id, inference: input.key });
          } else if (!account) throw refused();
          db.prepare("UPDATE api_limits SET revision=?, monthly=?, prompt=?, stop=? WHERE provider=?").run(
            revision,
            input.monthlyCents,
            input.taskCents,
            input.stopPercent,
            p.id,
          );
        } else throw refused();
        const result = inspect(p.id).view;
        if (result.revision !== revision || result.saved !== (input.action === "save")) throw refused();
        return result;
      });
    } catch {
      throw refused();
    }
  }
  return Object.freeze({ view: (id: unknown) => readTransaction(db, () => inspect(id).view), change, close: store.close });
}
