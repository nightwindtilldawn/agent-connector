import { useState } from "react";
import { Actions, Button, CardHelp, CopyField, Disclosure, FieldMessage, FolderField, Notice, Picker, TextField } from "./ui/index.ts";
import { nativeModes } from "./release-choice.ts";
import { SessionInfo, useAgentDraft } from "./AgentWorkspace.tsx";

type Checked = {
  cancelled?: boolean;
  missing?: boolean;
  offline?: boolean;
  installation?: string;
  ticket?: string;
  models?: string[];
  account?: string;
  reviewed?: boolean;
  next?: Step;
};
type Step = "check" | "download" | "login" | "models" | "reply" | "tools" | "command" | "review";
type Bridge = (request: object) => Promise<{ error?: string; value?: Checked }>;
const actions: Record<Step, string> = {
  check: "Check installation",
  download: "Install verified CLI",
  login: "Sign in",
  models: "Load models",
  reply: "Test reply",
  tools: "Test permissions",
  command: "Test command approval",
  review: "Review and save",
};
const modes = Object.entries(nativeModes)
  .filter(([id]) => id !== "trial")
  .map(([id, label]) => ({ id, label }));
const label = /^[A-Za-z0-9_-]{1,64}$/;
export function NativeSetup({
  agent,
  revision,
  busy,
  setBusy,
  refresh,
  available,
  active,
  activate,
}: {
  active: boolean;
  activate: (v: boolean) => void;
  agent: string;
  revision?: string;
  busy: boolean;
  setBusy: (v: boolean) => void;
  refresh: (strict: boolean) => Promise<void>;
  available: boolean;
}) {
  const bridge = (window as { agentConnector?: { setupAgent?: Bridge } }).agentConnector?.setupAgent;
  const [checked, setChecked] = useState<Checked>({});
  const [workspace, setWorkspace] = useState("");
  const [account, setAccount] = useState("");
  const [tenant, setTenant] = useState("personal");
  const [model, setModel] = useState("");
  const [mode, setMode] = useState("team");
  const [step, setStep] = useState<Step>("check");
  const [pending, setPending] = useState<Step>();
  const [error, setError] = useState("");
  const [hint, setHint] = useState("");
  useAgentDraft(agent + "-setup", active && (!!pending || !!checked.ticket || !!workspace.trim()));
  if (!bridge) return available ? null : <CardHelp>Open the desktop app to set up this agent.</CardHelp>;
  const name = agent === "muse" ? "Muse Code" : "Antigravity CLI";
  const target = { mode, model, account, tenant };
  const testing = ["reply", "tools", "command", "review"].includes(step);
  const valid = !!workspace.trim() && (!testing || (!!model && label.test(account) && label.test(tenant)));
  function reset() {
    setError("");
    setHint("");
    setChecked({});
    setModel("");
    setStep("check");
  }
  function button(action: Step, primary = false) {
    const body = { action, revision, agent, workspace: workspace.trim(), ticket: checked.ticket, ...(testing && { target }) };
    async function run() {
      if (!bridge || busy || !valid) return;
      setError("");
      setHint("");
      setBusy(true);
      setPending(action);
      try {
        const { value, error: failure } = await bridge(body);
        if (!value) {
          setError(failure ?? "Setup interrupted.");
          setStep("check");
          setChecked({});
          return;
        }
        if (value.cancelled) {
          setHint("Cancelled. No action taken.");
          return;
        }
        if (value.reviewed) {
          reset();
          await refresh(true);
          activate(false);
          setHint("Review saved. Select this setup, then confirm billing and trust separately.");
          return;
        }
        setChecked((old) => ({ ...old, ...value }));
        if (value.offline) {
          setHint("File verified. This client still needs a supported session connection.");
          return;
        }
        if (value.missing) {
          setHint("No verified installation found. Install a private copy for Agent Connector.");
          setStep("download");
          return;
        }
        if (action === "check" || action === "download") {
          setStep("models");
          setHint("Verified. Sign in or load models if you’re already signed in.");
          return;
        }
        if (action === "login") {
          setHint("Sign-in finished. Load models to verify the connection.");
          return;
        }
        if (action === "models") {
          if (!value.models?.length) {
            setHint("Muse hasn’t confirmed a browser sign-in. Complete setup in Muse, then load models again. No prompt sent.");
            return;
          }
          if (agent === "muse") setAccount(value.account ?? "");
          setModel(value.models?.length === 1 ? value.models[0] : "");
          setStep("reply");
          return;
        }
        setStep(value.next ?? (action === "reply" && (agent === "muse" || mode !== "owner") ? "tools" : "review"));
        setHint(
          action === "reply"
            ? "Reply verified."
            : value.next === "command"
              ? "File request declined. Check the command separately."
              : agent === "muse"
                ? "Read-only check finished. No tools were reported and the test folder stayed empty."
                : "Permissions verified.",
        );
      } catch {
        setStep("check");
        setChecked({});
        setError("Couldn’t verify setup. Check the connection before retrying.");
      } finally {
        setPending(undefined);
        setBusy(false);
      }
    }
    return (
      <Button
        variant={primary ? "primary" : "secondary"}
        wrap
        disabled={!valid || busy}
        busy={pending === action}
        subject={JSON.stringify(body)}
        onClick={() => void run()}
      >
        {agent === "muse" && action === "tools" ? "Test read-only access" : actions[action]}
      </Button>
    );
  }
  if (!active)
    return (
      <>
        <Button wrap disabled={busy} onClick={() => activate(true)}>
          Set up another model or session
        </Button>
        {hint && <FieldMessage tone="info">{hint}</FieldMessage>}
      </>
    );
  const locked = busy || step !== "reply";
  return (
    <>
      <div className="agent-fields">
        <div>
          <strong>Model</strong>
          <Picker
            label="Model"
            name={agent + "-model"}
            placeholder={testing ? "Choose model" : "Sign in to see models"}
            options={(checked.models ?? []).map((id) => ({ id, label: id }))}
            value={model}
            disabled={locked}
            onChange={setModel}
          />
        </div>
        <div>
          <strong>
            Session type <SessionInfo />
          </strong>
          <Picker
            label="Session type"
            name={agent + "-mode"}
            placeholder="Choose type"
            options={agent === "muse" ? modes.filter((option) => option.id !== "coding") : modes}
            value={mode}
            disabled={busy || (testing && locked)}
            onChange={setMode}
          />
        </div>
      </div>
      {agent === "muse" && (
        <CardHelp>Sign-in alone doesn’t confirm model access. Muse Code subscriptions and pay-as-you-go API keys are billed separately.</CardHelp>
      )}
      {agent === "muse" && (
        <Disclosure summary="Where to find Muse API keys">
          Open the{" "}
          <a href="https://dev.meta.ai/" target="_blank" rel="noopener noreferrer">
            Meta Model API dashboard
          </a>{" "}
          and choose API keys → Create API key. A separate key can incur usage charges. This setup uses browser sign-in. Keep keys out of account labels and
          chat.
        </Disclosure>
      )}
      <div className="agent-heading">Set up {name}</div>
      <FolderField
        name={agent + "-folder"}
        label="Workspace folder"
        placeholder="Full path to a project folder"
        value={workspace}
        disabled={busy}
        onChange={(e) => {
          reset();
          setWorkspace(e.target.value);
        }}
      />
      {testing && (
        <>
          <div className="agent-fields">
            <TextField
              label={agent === "muse" ? "Account fingerprint" : "Account label"}
              name={agent + "-account"}
              value={account}
              placeholder="Example: work"
              disabled={locked || agent === "muse"}
              onChange={(e) => setAccount(e.target.value)}
            />
            <TextField label="Billing label" name={agent + "-tenant"} value={tenant} disabled={locked} onChange={(e) => setTenant(e.target.value)} />
          </div>
          <CardHelp>Use short labels with letters, numbers, underscores or hyphens. Connector can’t verify the paying account.</CardHelp>
          <Notice tone="warning">
            {step === "review"
              ? "Saving records this review only. Billing, trust, startup and Team roles remain separate."
              : agent === "muse"
                ? "Each test sends one potentially billable prompt in a new empty folder. Connector declines every tool request."
                : "Each test sends one potentially billable prompt. Every requested action is declined. Use a workspace you’re willing to share."}
          </Notice>
        </>
      )}
      {step === "models" && (
        <CardHelp>
          {agent === "muse" ? "Choose Sign in to open the Agent Connector sign-in window. Follow Muse’s instructions there and press Enter if prompted. " : ""}
          Model discovery opens an empty session in this folder.
        </CardHelp>
      )}
      {error && <Notice tone="danger">{error}</Notice>}
      {hint && (
        <div role="status">
          <CardHelp>{hint}</CardHelp>
        </div>
      )}
      <Actions peers>
        {step === "models" && button("login")}
        {button(step, true)}
      </Actions>
      {(step !== "check" || available) && (
        <Button
          variant="quiet"
          disabled={busy}
          onClick={() => {
            reset();
            setWorkspace("");
            setAccount("");
            setTenant("personal");
            setMode("team");
            activate(!available);
          }}
        >
          {available ? "Cancel" : "Start over"}
        </Button>
      )}
      {checked.installation && (
        <Disclosure summary="Installation details">
          <CopyField label="Verified client" value={checked.installation} />
        </Disclosure>
      )}
    </>
  );
}
