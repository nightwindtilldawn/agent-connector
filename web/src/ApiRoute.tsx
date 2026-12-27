import { useRef, useState } from "react";
import { claudeAgent, startExample, type Choice, type Scenario } from "../../src/api-routes/claude-agent.ts";
import { budgetForPrompt, type PromptBudget } from "../../src/api-routes/gateway.ts";
import { compareStatement, defaultTolerance, sampleTariff } from "../../src/api-routes/pricing.ts";
import { threshold } from "../../src/billing-types.ts";
import { AgentLogo } from "./AgentLogo.tsx";
import {
  Actions,
  Badge,
  Button,
  Card,
  CardHelp,
  CardSection,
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

export function ApiAgentCard() {
  return (
    <Card mark={<AgentLogo agent="claude" size={24} />} title={claudeAgent.name} status={<Badge>{claudeAgent.funding} · Off</Badge>}>
      <CardHelp>{claudeAgent.reason} Try a sample prompt in Usage &amp; Billing.</CardHelp>
      <CardSection>
        <Disclosure summary="Requirements for live requests">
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
              note="Account eligibility, client compatibility and aggregate cost reporting need verification. No API key is collected."
            />
          </StatusList>
        </Disclosure>
      </CardSection>
    </Card>
  );
}

const initial = { month: "10.00", prompt: "0.10", spent: "0.00", percent: "80" };
const money = (n: number) => "$" + (n / 100).toFixed(2);
const cents = (text: string) => (/^\d{1,10}(?:\.\d{1,2})?$/.test(text) ? Math.round(Number(text) * 100) : NaN);
type Example = ReturnType<typeof startExample>;

function StatementExample({ estimated, stopAt }: { estimated: number; stopAt: number }) {
  const [report, setReport] = useState(((estimated + 1) / 100).toFixed(2));
  const [percent, setPercent] = useState(String(defaultTolerance.percent));
  const [floor, setFloor] = useState((defaultTolerance.minimumCents / 100).toFixed(2));
  const minimumCents = cents(floor);
  const reported = cents(report);
  const validPercent = /^\d{1,3}$/.test(percent) && Number(percent) <= 100;
  const result =
    validPercent && Number.isFinite(minimumCents) && Number.isFinite(reported)
      ? compareStatement(estimated, reported, { percent: Number(percent), minimumCents })
      : undefined;
  const invalid = "Enter dollars with up to two decimal places.";
  return (
    <Disclosure summary="Compare a sample monthly statement">
      <div className="ui-stack">
        <p className="ui-row-help">
          The month’s estimate is {money(estimated)}, including this prompt. Try a fictional provider total. Changes stay on this page.
        </p>
        <div className="api-budget-fields">
          <TextField
            label="Provider total USD"
            value={report}
            onChange={(e) => setReport(e.target.value)}
            inputMode="decimal"
            error={Number.isFinite(reported) ? undefined : invalid}
          />
          <TextField
            label="Tolerance %"
            value={percent}
            onChange={(e) => setPercent(e.target.value)}
            inputMode="numeric"
            error={validPercent ? undefined : "Enter 0 to 100."}
          />
          <TextField
            label="Minimum USD"
            value={floor}
            onChange={(e) => setFloor(e.target.value)}
            inputMode="decimal"
            error={Number.isFinite(minimumCents) ? undefined : invalid}
          />
        </div>
        {result && (
          <div aria-live="polite">
            <Notice
              tone={result.paused || reported >= stopAt ? "warning" : "info"}
              title={
                result.paused
                  ? "Spending paused for review"
                  : reported >= stopAt
                    ? "Monthly stop threshold reached"
                    : result.difference
                      ? "Budget adjusted automatically"
                      : "Totals match"
              }
            >
              The difference is {money(Math.abs(result.difference))}. The larger of the two tolerances is {money(result.tolerance)}.
              {result.paused
                ? " A corrected statement can clear the pause."
                : ` The budget now counts ${money(reported)} against the ${money(stopAt)} stop threshold.`}
            </Notice>
          </div>
        )}
      </div>
    </Disclosure>
  );
}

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
                : result.stopped
                  ? "The prompt is still reserved."
                  : "The prompt reservation is released at the estimated cost. No provider charge is confirmed."}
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
          {!result.waiting && !result.stopped && !result.pending && (
            <>
              <p className="ui-row-help">Fictional pricing · {sampleTariff}</p>
              <StatementExample estimated={budget.charged + result.estimate} stopAt={threshold(budget.rule.monthlyCents, budget.rule.stopPercent)} />
            </>
          )}
        </section>
      )}
    </div>
  );
}

export function ApiBilling({ editable }: { editable: boolean }) {
  return (
    <SettingsGroup id="api-routes" title="API billing" help={claudeAgent.reason}>
      <Disclosure
        section
        className="billing-provider"
        summary={
          <span className="billing-name">
            <AgentLogo agent="claude" size={16} />
            {claudeAgent.name}
          </span>
        }
        meta={editable ? "Offline example" : "Off"}
      >
        {editable ? <BudgetExample /> : <p className="ui-row-help">Open the desktop app to try a sample budget.</p>}
      </Disclosure>
    </SettingsGroup>
  );
}
