import { promptGateway, type PromptBudget, type PromptGateway, type ReceiptResult } from "./gateway.ts";

// A UI descriptor only. No live integration, provider override, endpoint, SDK
// or credential store is registered for this route.
export const claudeAgent = Object.freeze({
  id: "claude-agent",
  name: "Claude Agent",
  funding: "API",
  available: false,
  reason: "Live requests are off until the metering gateway and final charges are verified.",
});

export interface SampleRequest {
  model: "sample";
  input: number;
  maxOutput: number;
}
interface SampleUsage {
  input: number;
  output: number;
}
export type ReportUsage = (usage: SampleUsage) => ReceiptResult;
export type SampleTransport = (request: Readonly<SampleRequest>, report: ReportUsage) => void;
const tokens = (n: number) => Number.isSafeInteger(n) && n >= 0 && n <= 1_000_000;

// A deliberately synthetic tariff. Round the combined price upward once per
// request. Neither these prices nor this model describe a provider offering.
const sampleCents = (input: number, output: number) => Math.ceil((input + 2 * output) / 100);

export function quoteSample(attempt: string, input: SampleRequest) {
  const request = Object.freeze({ ...input });
  if (Object.keys(request).length !== 3 || request.model !== "sample" || !tokens(request.input) || !tokens(request.maxOutput) || !request.maxOutput) return;
  const identity = JSON.stringify([attempt, request.model, request.input, request.maxOutput]);
  return { request, identity, ceiling: sampleCents(request.input, request.maxOutput) };
}

export function sendSample(
  gateway: PromptGateway,
  attempt: string,
  input: SampleRequest,
  transport: SampleTransport,
  record?: (cents: number, evidence: string) => void,
) {
  const quote = quoteSample(attempt, input);
  if (!quote) {
    gateway.stop("The gateway cannot price this request.");
    return "blocked";
  }
  const { request, identity, ceiling } = quote;
  return gateway.forward(
    attempt,
    ceiling,
    (report) => {
      transport(request, (usage) => {
        const observed = { ...usage };
        if (Object.keys(observed).length !== 2 || !tokens(observed.input) || !tokens(observed.output)) return report(Number.NaN);
        const cents = sampleCents(observed.input, observed.output);
        const evidence = JSON.stringify([observed.input, observed.output]);
        const result = report(cents, evidence);
        record?.(cents, evidence);
        if (observed.input > request.input || observed.output > request.maxOutput) gateway.stop("Usage exceeded the request limits.");
        return result;
      });
    },
    identity,
  );
}

export type Choice = "allow" | "deny" | "stop";
export type Scenario = "approval" | "missing" | "parallel";

// One owner decision on a fixed, fictional file. There is no path parameter,
// file access, subscription profile or external connection. The page uses a
// scripted clock so waiting to read a decision never races a real timer.
export function startExample(budget: PromptBudget, scenario: Scenario) {
  let clock = Date.UTC(2026, 0, 1);
  const gateway = promptGateway(
    "example",
    budget,
    () => true,
    () => clock,
  );
  const request = (attempt: string, transport: SampleTransport) => sendSample(gateway, attempt, { model: "sample", input: 100, maxOutput: 100 }, transport);
  const reply: SampleTransport = (_, report) => {
    report({ input: 100, output: 50 });
  };
  let waiting = false;
  let outcome = "";
  if (scenario === "parallel") {
    const reports: ReportUsage[] = [];
    request("prompt", (_, report) => reports.push(report));
    request("helper", (_, report) => reports.push(report));
    for (const report of reports.reverse()) report({ input: 100, output: 50 });
    outcome = "Both requests finished.";
  } else if (scenario === "missing") {
    request("prompt", () => {});
    clock += 10_000;
    request("retry", reply);
    outcome = "No usage report arrived. The retry was blocked.";
  } else {
    request("prompt", reply);
    waiting = !gateway.snapshot().stopped;
  }
  function view() {
    const state = gateway.snapshot();
    return { ...state, waiting, outcome: scenario === "missing" && state.pending ? outcome : state.stopped || outcome };
  }
  function choose(choice: Choice) {
    if (!waiting) return view();
    waiting = false;
    if (choice === "allow") {
      request("follow-up", reply);
      outcome = "The sample edit was approved once. The follow-up finished.";
    } else if (choice === "deny") outcome = "Edit declined. No follow-up was sent.";
    else gateway.stop("Example stopped. No further requests will be sent.");
    return view();
  }
  return { view, choose };
}
