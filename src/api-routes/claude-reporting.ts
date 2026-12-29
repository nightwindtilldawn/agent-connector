// The private supervised host owns both the ledger lock and this session.
// A reporting session can survive a restart of the app only with a fresh
// explicit credential. It cannot mint an inference lease or enable spending.
import type { Db } from "../db.ts";
import { gatewayScope } from "../billing-statements.ts";
import { writeTransaction } from "../transaction.ts";
import type { Account, Accounts } from "./accounts.ts";
import { conversationCosts, reportScope } from "./conversation-costs.ts";
import { costEndpoint } from "./claude-costs.ts";

export interface ClaudeReporting {
  workspace: string;
  admin: string;
}

const unavailable = () => Error("Claude reporting needs a dedicated workspace and a separate reporting credential.");

export function trialReports(db: Db, saved: () => Account | undefined, transport: (request: Request) => Promise<Response>, settings?: ClaudeReporting) {
  const workspace = settings?.workspace;
  const admin = settings?.admin;
  if (
    settings !== undefined &&
    (typeof workspace !== "string" || !/^wrkspc_[A-Za-z0-9]{1,96}$/.test(workspace) || typeof admin !== "string" || !/^sk-ant-admin[!-~]{8,4084}$/i.test(admin))
  )
    throw unavailable();
  const binding = reportScope(db);
  let reader: ReturnType<typeof conversationCosts> | undefined;
  let connection: AbortController | undefined;
  function stop() {
    connection?.abort();
    reader?.close();
    connection = undefined;
    reader = undefined;
  }
  function pinned(account: Account) {
    return binding.get(gatewayScope(account.provider, account.id)) === binding.dimensions(account.provider, workspace);
  }
  function start(account: Account) {
    if (reader || !account.enabled || (settings && !pinned(account))) throw unavailable();
    const session = new AbortController();
    const lease = Object.freeze({ ...account, reporting: !!settings });
    const current = (candidate: Account) => {
      if (session.signal.aborted || candidate !== lease) return false;
      const live = saved();
      return !!live?.enabled && live.id === lease.id && live.revision === lease.revision && (!settings || pinned(lease));
    };
    const store: Pick<Accounts, "current" | "withKey"> = {
      current,
      withKey(candidate, purpose, send) {
        if (purpose !== "reporting" || !admin || !current(candidate)) throw unavailable();
        return send(admin);
      },
    };
    connection = session;
    reader = conversationCosts({
      db,
      account: lease,
      store,
      current: () => current(lease),
      grossFloor: true,
      pauseOnConflict: true,
      ...(settings && {
        workspace,
        readCosts(url: URL, init: RequestInit) {
          if (
            !current(lease) ||
            url.origin + url.pathname !== costEndpoint ||
            url.searchParams.get("workspace_ids[]") !== workspace ||
            init.redirect !== "error" ||
            !init.signal
          )
            throw unavailable();
          return transport(new Request(url, { ...init, method: "GET", signal: AbortSignal.any([init.signal, session.signal]) }));
        },
      }),
    });
  }

  // Do not retrospectively attribute an unscoped history to a workspace.
  // Pin the verified scope before the first possible send, including when
  // the owner opts into reporting only on a later launch.
  const prior = saved();
  if (prior?.enabled && (!settings || pinned(prior))) start(prior);
  else if (settings && db.prepare("SELECT 1 FROM billing_request_holds").get()) throw unavailable();
  return {
    stop,
    requiredWorkspace: workspace,
    bind(account: Account, verified?: string) {
      if (reader || (settings && verified !== workspace)) throw unavailable();
      const scope = gatewayScope(account.provider, account.id);
      const target = verified ? binding.dimensions(account.provider, verified) : undefined;
      writeTransaction(db, () => {
        const existing = binding.get(scope);
        if (existing === target) return;
        if (db.prepare("SELECT 1 FROM billing_request_holds").get() || db.prepare("SELECT 1 FROM billing_current_statements WHERE scope=?").get(scope)) {
          if (existing !== undefined || settings) throw unavailable();
          return; // legacy unscoped trial stays unscoped
        }
        if (target) db.prepare("INSERT OR REPLACE INTO chat_report_scope VALUES(?,?)").run(scope, target);
        else db.prepare("DELETE FROM chat_report_scope WHERE scope=?").run(scope);
        if (binding.get(scope) !== target) throw unavailable();
      });
      start(account);
    },
    view: () => reader?.view(),
  };
}
