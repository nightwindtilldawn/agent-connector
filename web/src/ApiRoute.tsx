import { api } from "./api.ts";
import { useRef, useState } from "react";
import { claudeAgent, startExample, type Choice, type Scenario } from "../../src/api-routes/claude-agent.ts";
import { budgetForPrompt, type PromptBudget } from "../../src/api-routes/gateway.ts";
import { AgentLogo } from "./AgentLogo.tsx";
import {
  Actions,
  Dialog,
  SettingRow,
  Button,
  CardHelp,
  Disclosure,
  FieldMessage,
  Notice,
  ProgressBar,
  Select,
  SettingsGroup,
  StatusItem,
  StatusList,
  TextField,
} from "./ui/index.ts";

export function ApiAgentRow() {
  const [open, show] = useState(false);
  return (
    <>
      <SettingRow
        id="claude-api-preview"
        label={
          <span className="billing-name">
            <AgentLogo agent="claude" size={16} />
            {claudeAgent.name} {claudeAgent.funding}
          </span>
        }
        help="Preview · Live requests off"
      >
        <Button size="sm" aria-haspopup="dialog" onClick={() => show(true)}>
          Requirements
        </Button>
      </SettingRow>
      <Dialog title="Requirements for live requests" open={open} stepEscape onClose={() => show(false)}>
        <CardHelp>{claudeAgent.reason} The offline example is in Diagnostics.</CardHelp>
        <StatusList>
          <StatusItem tone="off" label="Session" value="Desktop owner only" note="One owner-opened session, separate from Claude Code and Team." />
          <StatusItem
            tone="off"
            label="Billing"
            value="Monitored Budget only"
            note="Every request must go through the metering gateway. Charges may exceed the budget."
          />
          <StatusItem
            tone="off"
            label="Qualification"
            value="Pending"
            note="Account eligibility, client compatibility and final charge reporting need verification. No API key is collected."
          />
        </StatusList>
      </Dialog>
    </>
  );
}

const initial = { month: "10.00", prompt: "0.10", spent: "0.00", percent: "80" };
const money = (n: number) => "$" + (n / 100).toFixed(2);
const cents = (text: string) => (/^\d{1,10}(?:\.\d{1,2})?$/.test(text) ? Math.round(Number(text) * 100) : NaN);
type Example = ReturnType<typeof startExample>;

function BudgetExample() {
  const [fields, edit] = useState(initial);
  const [scenario, select] = useState<Scenario>("approval");
  const [session, setSession] = useState<Example>();
  const result = session?.view();
  const feedback = useRef<HTMLElement>(null);
  const budget: PromptBudget = {
    rule: {
      mode: "monitored",
      sources: ["api"],
      taskCents: cents(fields.prompt),
      monthlyCents: cents(fields.month),
      stopPercent: /^[1-9]\d?$/.test(fields.percent) ? Number(fields.percent) : NaN,
    },
    charged: cents(fields.spent),
    acceptOvershoot: true,
  };
  let available: ReturnType<typeof budgetForPrompt> | undefined;
  let error = "";
  try {
    available = budgetForPrompt(budget);
  } catch (e) {
    error = (e as Error).message;
  }
  function field(key: keyof typeof fields, label: string) {
    const percent = key === "percent";
    const invalid = percent ? !Number.isFinite(budget.rule.stopPercent) : !Number.isFinite(cents(fields[key]));
    return (
      <TextField
        label={label}
        inputMode={percent ? "numeric" : "decimal"}
        value={fields[key]}
        disabled={result?.waiting}
        error={invalid ? (percent ? "Enter 1 to 99." : "Use dollars and up to two decimal places.") : undefined}
        onChange={(e) => {
          edit({ ...fields, [key]: e.target.value });
          setSession(undefined);
        }}
      />
    );
  }
  function show(next: Example) {
    setSession(next);
    requestAnimationFrame(() => feedback.current?.focus());
  }
  function decide(choice: Choice) {
    if (!session?.view().waiting) return;
    session.choose(choice);
    show({ ...session });
  }
  return (
    <div className="ui-stack">
      <p className="ui-row-help">
        Try Monitored Budget with fictional prices. This example runs on this page. It never sends a prompt, edits a file or saves billing settings.
      </p>
      <div className="api-budget-fields">
        {field("month", "Monthly USD")}
        {field("spent", "Already spent USD")}
        {field("prompt", "Per prompt USD")}
        {field("percent", "Stop at %")}
      </div>
      <Select
        label="Sample prompt"
        value={scenario}
        disabled={result?.waiting}
        onChange={(e) => {
          select(e.target.value as Scenario);
          setSession(undefined);
        }}
      >
        <option value="approval">Edit with approval</option>
        <option value="parallel">Two simultaneous requests</option>
        <option value="missing">Missing usage report</option>
      </Select>
      {available ? (
        <p className="ui-row-help">
          Reserve {money(available.reserved)} for this prompt. Stop at {money(available.stopAt)}. Each sample request needs a {money(3)} allowance.
        </p>
      ) : (
        <FieldMessage tone="warning">{error}</FieldMessage>
      )}
      <Actions>
        <Button variant="primary" disabled={!available || result?.waiting} onClick={() => show(startExample(budget, scenario))}>
          Run example
        </Button>
        <Button
          disabled={result?.waiting}
          onClick={() => {
            edit(initial);
            select("approval");
            setSession(undefined);
          }}
        >
          Reset
        </Button>
      </Actions>
      {result && (
        <section className="ui-stack" ref={feedback} tabIndex={-1} aria-label="Example result">
          <Notice tone={result.stopped ? "warning" : "info"} title={result.waiting ? "Allow a sample edit?" : result.outcome}>
            {result.waiting
              ? "Replace “Draft” with “Ready” in the fictional notes.txt. Allowing it requests one follow-up."
              : result.pending
                ? "The outstanding allowance stays reserved."
                : "These are estimates. No actual charge was recorded."}
          </Notice>
          {result.waiting && (
            <Actions>
              <Button variant="primary" onClick={() => decide("allow")}>
                Allow once
              </Button>
              <Button onClick={() => decide("deny")}>Deny</Button>
              <Button onClick={() => decide("stop")}>Stop example</Button>
            </Actions>
          )}
          <ProgressBar
            label="Estimated and outstanding cents against the stop threshold"
            value={Math.min(result.stopAt, result.estimate + result.held)}
            max={result.stopAt}
          />
          <StatusList wrap>
            <StatusItem tone="neutral" label="Requests" value={result.requests} />
            <StatusItem tone="neutral" label="Estimated" value={money(result.estimate)} />
            <StatusItem tone={result.pending ? "warning" : "neutral"} label="Outstanding" value={money(result.held)} />
          </StatusList>
        </section>
      )}
    </div>
  );
}

export function BillingPreview() {
  const [state, setState] = useState<"closed" | "reading" | "off" | "ready" | "failed">("closed");
  async function check() {
    setState("reading");
    try {
      setState((await api.billing()).editable ? "ready" : "off");
    } catch {
      setState("failed");
    }
  }
  return (
    <SettingsGroup id="api-routes" title="Offline billing simulator" help="Fictional amounts only. This preview cannot send requests or change real budgets.">
      <Disclosure
        section
        className="billing-provider"
        summary={
          <span className="billing-name">
            <AgentLogo agent="claude" size={16} />
            {claudeAgent.name}
          </span>
        }
        meta="Simulation"
      >
        {state === "ready" ? (
          <BudgetExample />
        ) : state === "off" ? (
          <p className="ui-row-help">Open the desktop app to try a sample budget.</p>
        ) : (
          <>
            <Button busy={state === "reading"} onClick={check}>
              Open offline example
            </Button>
            {state === "failed" && <FieldMessage tone="danger">Couldn’t check desktop access. Try again.</FieldMessage>}
          </>
        )}
      </Disclosure>
    </SettingsGroup>
  );
}
