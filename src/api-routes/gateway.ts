// One synchronous writer per owner-opened prompt. All attempts, including helpers
// and retries, draw from its existing reservation. No IO, provider or price table here.
import { type Rule, threshold } from "../billing-types.ts";

export interface PromptBudget {
  rule: Rule;
  acceptOvershoot: boolean;
  charged: number;
}

const amount = (n: number) => Number.isSafeInteger(n) && n >= 0 && n <= 999_999_999_999;

export function budgetForPrompt({ rule, charged, acceptOvershoot }: PromptBudget) {
  const { mode, sources, monthlyCents, taskCents, stopPercent } = rule;
  if (mode !== "monitored" || !Array.isArray(sources) || sources.length !== 1 || sources[0] !== "api" || acceptOvershoot !== true)
    throw Error("Only Monitored Budget with API billing and risk acceptance can fund this route.");
  return previewLimits({ monthlyCents, taskCents, stopPercent }, charged);
}

// Pure arithmetic for the private setup screen. This never authorizes a prompt.
export function previewLimits({ monthlyCents, taskCents, stopPercent }: Pick<Rule, "monthlyCents" | "taskCents" | "stopPercent">, charged: number) {
  if (
    !amount(monthlyCents) ||
    !amount(taskCents) ||
    !amount(charged) ||
    !taskCents ||
    taskCents > monthlyCents ||
    !Number.isInteger(stopPercent) ||
    stopPercent < 1 ||
    stopPercent > 99
  )
    throw Error("Check the monthly budget, prompt budget and stop percentage.");
  const reserved = Math.min(taskCents, Math.max(0, monthlyCents - charged));
  const stopAt = Math.min(threshold(reserved, stopPercent), threshold(monthlyCents, stopPercent) - charged);
  if (stopAt <= 0) throw Error("The monthly stop threshold has been reached.");
  return { reserved, stopAt };
}

type Pending = { ceiling: number; identity: string; receipt?: number; usage?: string; sentAt: number };
export type RequestResult = "sent" | "replay" | "blocked";
export type ReceiptResult = "counted" | "replay" | "unconfirmed";

export function promptGateway(id: string, budget: PromptBudget, current: () => boolean, now = Date.now) {
  if (!id) throw Error("A prompt reservation is required.");
  const { reserved, stopAt } = budgetForPrompt(budget);
  const attempts = new Map<string, Pending>();
  let estimate = 0,
    held = 0,
    pending = 0;
  let stopped = "",
    unreliable = false;
  let atLimit = false;
  let at = now();
  // A poll can observe time advancing without new usage. Never let the next
  // dispatch go back behind that poll, or use it to refresh an old report.
  let latest = at;
  const month = new Date(at).toISOString().slice(0, 7);
  function stop(reason: string) {
    stopped ||= reason || "Stopped.";
  }
  function pause(reason: string) {
    unreliable = true;
    stop(reason);
  }
  function check() {
    try {
      const allowed = current();
      const time = now();
      if (!allowed) stop("Permission or route qualification changed.");
      else if (
        !Number.isSafeInteger(time) ||
        time < latest ||
        time - at >= 10_000 ||
        [...attempts.values()].some((request) => request.receipt === undefined && (time < request.sentAt || time - request.sentAt >= 10_000))
      )
        stop("Usage is out of date.");
      else if (new Date(time).toISOString().slice(0, 7) !== month) stop("The billing month ended.");
      else latest = time;
    } catch {
      stop("The reservation could not be verified.");
    }
    return !stopped;
  }
  // Only the trusted transport gets the receipt closure. It binds the attempt
  // and prompt even if a result arrives late, after a stop or out of order.
  function receipt(entry: Pending, cents: number, usage?: string): ReceiptResult {
    if (!amount(cents)) {
      pause("Usage is missing or invalid.");
      return "unconfirmed";
    }
    if (entry.receipt !== undefined) {
      if (entry.receipt === cents && entry.usage === usage) return "replay";
      pause("Conflicting usage reports.");
      return "unconfirmed";
    }
    check();
    pending--;
    held -= entry.ceiling;
    estimate += cents;
    entry.receipt = cents;
    entry.usage = usage;
    at = latest;
    if (cents > entry.ceiling) pause("Reported usage exceeded the request allowance.");
    else if (estimate >= stopAt && !stopped) {
      atLimit = true;
      stop("The stop threshold was reached.");
    }
    return "counted";
  }

  function forward(
    attempt: string,
    ceiling: number,
    send: (report: (cents: number, usage?: string) => ReceiptResult) => void,
    identity = attempt,
  ): RequestResult {
    if (!check()) return "blocked";
    if (!attempt || !amount(ceiling) || !ceiling) {
      stop("This request has no reliable price.");
      return "blocked";
    }
    const prior = attempts.get(attempt);
    if (prior) {
      if (prior.ceiling === ceiling && prior.identity === identity) return "replay";
      pause("Conflicting request identifiers.");
      return "blocked";
    }
    if (estimate + held + ceiling > stopAt) {
      stop("The next request would exceed the stop threshold.");
      return "blocked";
    }
    const entry = { ceiling, identity, sentAt: latest };
    attempts.set(attempt, entry);
    held += ceiling;
    pending++;
    // Install the hold before even a synchronous, reentrant dispatch. A throw
    // may mean the request left the process, so keep the hold in that case.
    try {
      send((cents, usage) => receipt(entry, cents, usage));
    } catch {
      pause("Request delivery is unconfirmed.");
    }
    return "sent";
  }

  const meter = {
    sources: ["api"] as const,
    async read(task: string, signal: AbortSignal) {
      if (signal.aborted || task !== id || stopped || !check()) throw Error("No current estimate.");
      return { id, currency: "USD", source: "api", kind: "estimate", cents: estimate, at } as const;
    },
    async cancel(task: string) {
      if (task !== id) throw Error("Unknown prompt.");
      stop("Stopped by the owner.");
    },
  };
  return {
    forward,
    unconfirmed: pause,
    current: check,
    meter,
    stop,
    snapshot: () => ({ id, reserved, stopAt, estimate, at, held, pending, requests: attempts.size, stopped, unreliable, atLimit }),
  };
}

export type PromptGateway = ReturnType<typeof promptGateway>;
