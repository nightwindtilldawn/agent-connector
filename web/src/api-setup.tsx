import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  setupProviders as apiProviders,
  validLimits,
  validInferenceKey,
  type ApiSetupView,
  type ApiSetupAction,
} from "../../src/api-routes/provider-catalog.ts";
import { previewLimits } from "../../src/api-routes/gateway.ts";
import { threshold } from "../../src/billing-types.ts";
import { dollars, parseAmount } from "./billing-draft.ts";
import { AgentLogo } from "./AgentLogo.tsx";
import { AgentBanner } from "./AgentBanner.tsx";
import { apiLabel } from "./ApiSetupLink.tsx";
import { ClaudeConversation } from "./ClaudeConversation.tsx";
import type { ClaudeView, ClaudeAction } from "../../src/api-routes/workbench.ts";
import { ApiPreview } from "./ApiPreview.tsx";
import { CloudUsageKey } from "./CloudUsageKey.tsx";
import type { PreviewCommand, PreviewView, OpenGPT, OpenClaude, UsageKeyAction, UsageKeyView } from "../../src/api-routes/provider-catalog.ts";
import { Dialog, Actions, Badge, Button, Card, CardHelp, CardSection, Confirm, Disclosure, Notice, StatusList, StatusItem, TextField } from "./ui/index.ts";
import "./styles.css";
import "./ui/tokens.css";
import "./ui/ui.css";
import "./agent-workspace.css";
import "./api-setup.css";

type Reply = { view: ApiSetupView; theme: string; reporting: boolean; limitsOnly: boolean; workspace: boolean } | null;
type UsageReply = { usageKey: UsageKeyView; theme: string } | null;
declare global {
  interface Window {
    privateApiSetup?: {
      read(): Promise<Reply | UsageReply>;
      save(input: ApiSetupAction): Promise<Reply>;
      save(input: UsageKeyAction): Promise<UsageReply>;
      claude(input: OpenClaude | ClaudeAction | null): Promise<{ claude: ClaudeView; declined?: boolean } | null>;
      preview(input: PreviewCommand | OpenGPT | { action: "open"; revision: string } | null): Promise<PreviewView | null>;
    };
  }
}

function ClaudeDesktop({ initial }: { initial: ClaudeView }) {
  const [view, show] = useState(initial);
  const [busy, working] = useState(false);
  const [stale, mark] = useState(false);
  const [problem, warn] = useState("");
  const pending = useRef<Promise<void> | null>(null);
  const writing = useRef(false);
  async function read() {
    if (writing.current || pending.current) return;
    pending.current = window
      .privateApiSetup!.claude(null)
      .then((result) => {
        if (!result?.claude?.conversation?.supervised) throw Error();
        show(result.claude);
        mark(false);
      })
      .catch(() => mark(true))
      .finally(() => {
        pending.current = null;
      });
    await pending.current;
  }
  const active = view.status === "running" || view.status === "approval";
  useEffect(() => {
    const timer = setInterval(() => void read(), active ? 180 : 2000);
    return () => clearInterval(timer);
  }, [active]);
  async function change(action: ClaudeAction) {
    if (writing.current) return false;
    writing.current = true;
    working(true);
    warn("");
    try {
      await pending.current;
      const result = await window.privateApiSetup!.claude(action);
      if (!result?.claude?.conversation?.supervised) throw Error();
      show(result.claude);
      mark(false);
      return !result.declined;
    } catch {
      mark(true);
      warn("Couldn’t confirm that action. Check the saved conversation before trying again.");
      return false;
    } finally {
      writing.current = false;
      working(false);
    }
  }
  return (
    <ClaudeConversation
      settingsOpen={false}
      session={{ busy, stale, problem, change, read }}
      view={view}
      conversation={view.conversation!}
      back={() => window.close()}
    />
  );
}
function Editor({ initial, workspace, limitsOnly, reporting }: { reporting: boolean; initial: ApiSetupView; workspace: boolean; limitsOnly: boolean }) {
  const [claudeView, setClaude] = useState<ClaudeView>();
  const claude = initial.provider === "claude-agent";
  const [view, setView] = useState(initial);
  const [monthly, month] = useState(dollars(initial.monthlyCents));
  const [perPrompt, prompt] = useState(dollars(initial.taskCents));
  const [percent, stop] = useState(String(initial.stopPercent));
  const [busy, working] = useState(false);
  const [discard, ask] = useState(false);
  const [chat, openChat] = useState<PreviewView>();
  const [project, setProject] = useState("");
  const reportingFields = useRef<HTMLDivElement | null>(null);
  const takeAdmin = () => {
    const field = reportingFields.current?.querySelector<HTMLInputElement>('input[type="password"]');
    if (!field) return;
    const value = field.value.trim();
    field.value = "";
    return value;
  };
  const [message, notify] = useState<{ error?: boolean; text: string }>();
  const key = useRef<HTMLInputElement | null>(null);
  const [entered, filled] = useState(false);
  const [invalid, bad] = useState(false);
  const { provider, revision, saved } = view;
  const profile = apiProviders.find((p) => p.id === provider)!;
  const limits = { monthlyCents: parseAmount(monthly), taskCents: parseAmount(perPrompt), stopPercent: /^\d{1,2}$/.test(percent) ? Number(percent) : NaN };
  const valid = validLimits(limits);
  const changed = limits.monthlyCents !== view.monthlyCents || limits.taskCents !== view.taskCents || limits.stopPercent !== view.stopPercent;
  const preview = valid && limits.taskCents ? previewLimits(limits, 0) : null;
  const locked = busy || invalid || !valid || (!entered && (!saved || !changed));
  async function submit(remove = false) {
    if (busy || (!remove && locked)) return;
    if (remove || entered) {
      takeAdmin();
      setProject("");
    }
    const value = key.current?.value.trim();
    if (key.current) key.current.value = "";
    filled(false);
    bad(false);
    notify(undefined);
    working(true);
    try {
      if (!remove && entered && !value) throw Error();
      const result = await window.privateApiSetup!.save(
        remove ? { action: "remove", provider, revision } : { action: "save", provider, revision, ...limits, ...(value ? { key: value } : {}) },
      );
      if (!result || result.view.provider !== provider) throw Error();
      const next = result.view;
      if (limitsOnly) {
        closing.current = true;
        window.close();
        return;
      }
      setView(next);
      month(dollars(next.monthlyCents));
      prompt(dollars(next.taskCents));
      stop(String(next.stopPercent));
      notify({ text: remove ? "Key removed. Your limits are saved." : "Saved on this computer. Spending remains off." });
    } catch {
      notify({ error: true, text: "Couldn’t confirm the change. Reopen the window to check saved settings. Use a different key for each provider." });
    } finally {
      working(false);
    }
  }

  async function previewChat(supervised = false) {
    working(true);
    try {
      const reporting = takeAdmin();
      if (
        supervised &&
        ((project && !(claude ? /^wrkspc_[A-Za-z0-9]{1,96}$/ : /^proj_[A-Za-z0-9_-]{1,100}$/).test(project.trim())) ||
          (reporting && (!project.trim() || !(claude ? /^sk-ant-admin[!-~]{8,4084}$/ : /^sk-admin-[!-~]{8,4000}$/).test(reporting))))
      ) {
        notify({
          error: true,
          text: claude
            ? "Use a dedicated wrkspc_ ID with an Anthropic Admin key for reporting. Leave both blank for estimates only."
            : "For reports, enter a dedicated OpenAI project ID and an Admin API key. Leave both blank to use estimates only.",
        });
        return;
      }
      if (claude) {
        if (!supervised) throw Error();
        const result = await window.privateApiSetup!.claude({
          action: "open-claude",
          revision,
          ...(project.trim() ? { project: project.trim() } : {}),
          ...(reporting ? { admin: reporting } : {}),
        });
        if (!result?.claude?.conversation?.supervised) throw Error();
        setClaude(result.claude);
        return;
      }
      const state = await window.privateApiSetup!.preview(
        supervised
          ? { action: "open-gpt", revision, ...(project.trim() ? { project: project.trim() } : {}), ...(reporting ? { admin: reporting } : {}) }
          : { action: "open", revision },
      );
      if (!state || state.provider !== provider || !!state.supervised !== supervised) throw Error();
      openChat(state);
      window.scrollTo(0, 0);
    } catch {
      notify({
        error: true,
        text: claude
          ? "Couldn’t start Claude. Check Sonnet 4.6 access, the workspace and desktop installation, then reopen. No prompt was sent."
          : "Couldn’t open the chat. Close the window and reopen the provider.",
      });
    } finally {
      working(false);
    }
  }
  const closing = useRef(false);
  const dirty = !claudeView && !chat && (entered || changed || !!project);
  function cancel() {
    if (busy) return;
    if (dirty) ask(true);
    else window.close();
  }
  useEffect(() => {
    if (!dirty && !busy) return;
    function before(e: BeforeUnloadEvent) {
      if (closing.current) return;
      e.preventDefault();
      e.returnValue = true;
      if (!busy) ask(true);
    }
    window.addEventListener("beforeunload", before);
    return () => window.removeEventListener("beforeunload", before);
  }, [dirty, busy]);
  const confirm = (
    <Dialog
      open={discard}
      onClose={() => ask(false)}
      title="Discard unsaved changes?"
      footer={
        <Actions peers>
          <Button onClick={() => ask(false)}>Keep editing</Button>
          <Button
            variant="danger"
            onClick={() => {
              closing.current = true;
              window.close();
            }}
          >
            Discard
          </Button>
        </Actions>
      }
    >
      Unsaved changes in this window will be lost.
    </Dialog>
  );
  if (claudeView) return <ClaudeDesktop initial={claudeView} />;
  if (chat) return <ApiPreview initial={chat} />;
  const launch = (provider === "openai-api" || claude) && saved && (
    <Card title={claude ? "Claude Agent · Sonnet 4.6" : "Supervised GPT"} status={<Badge>API</Badge>}>
      <CardHelp>
        Each paid send needs your confirmation. Your message and recent exchanges go to {profile.name}.{" "}
        {claude && "Opening chat checks model access with Anthropic. Tools need separate permission."} Changing the key starts a separate history.
      </CardHelp>
      <div ref={reportingFields}>
        <Disclosure open={reporting} summary={claude ? "Workspace and cost reporting (optional)" : "Project and cost reporting (optional)"}>
          <CardSection>
            <TextField
              label={claude ? "Dedicated workspace ID" : "Dedicated project ID"}
              placeholder={claude ? "wrkspc_…" : "proj_…"}
              value={project}
              disabled={busy}
              onChange={(e) => {
                takeAdmin();
                setProject(e.currentTarget.value);
              }}
            />
            <TextField label={profile.name + " Admin API key"} type="password" disabled={busy} autoComplete="off" spellCheck={false} name="reporting-key" />
            <CardHelp>
              Use a dedicated {claude ? "workspace" : "project"} with no other activity. With both fields, we check closed {claude ? "hours" : "days"} now and
              every five hours while chat is open. The Admin key stays in memory for this window. Reuse the same ID to reopen its chats.
            </CardHelp>
          </CardSection>
        </Disclosure>
      </div>
      <Actions>
        <Button disabled={busy || entered || changed || !view.taskCents} onClick={() => previewChat(true)}>
          {claude ? "Open Claude chat" : "Open GPT chat"}
        </Button>
      </Actions>
      {!view.taskCents && <CardHelp>Save positive monthly and per-prompt limits first.</CardHelp>}
    </Card>
  );
  const fields = (
    <>
      <div className="api-limit-fields">
        <TextField
          label="Monthly budget"
          error={Number.isNaN(limits.monthlyCents) ? "Use USD with up to two decimals." : undefined}
          inputMode="decimal"
          value={monthly}
          disabled={busy}
          onChange={(e) => month(e.currentTarget.value)}
        />
        <TextField
          label="Per prompt"
          error={
            Number.isNaN(limits.taskCents) ? "Use USD with up to two decimals." : limits.taskCents > limits.monthlyCents ? "Exceeds monthly budget." : undefined
          }
          inputMode="decimal"
          value={perPrompt}
          disabled={busy}
          onChange={(e) => prompt(e.currentTarget.value)}
        />
        <TextField
          label="Stop at (%)"
          error={!(limits.stopPercent >= 1 && limits.stopPercent <= 99) ? "Enter 1–99." : undefined}
          inputMode="numeric"
          value={percent}
          disabled={busy}
          onChange={(e) => stop(e.currentTarget.value)}
        />
      </div>
      {!valid ? (
        <Notice tone="warning">Enter two positive USD amounts or two zeros. Use up to two decimals. The prompt must fit the month. Stop at 1–99%.</Notice>
      ) : preview ? (
        <CardSection>
          <StatusList wrap>
            <StatusItem tone="neutral" label="Monthly stop" value={"$" + dollars(threshold(limits.monthlyCents, limits.stopPercent))} />
            <StatusItem tone="neutral" label="Per-prompt stop" value={"$" + dollars(preview.stopAt)} />
          </StatusList>
          <CardHelp>
            Up to ${dollars(preview.reserved)} is held before sending. Estimates include a 20% budget buffer until a matching cost report arrives. A stop can
            take time.
          </CardHelp>
        </CardSection>
      ) : (
        <CardHelp>No prompt allowance.</CardHelp>
      )}
    </>
  );
  if (limitsOnly)
    return (
      <main className="api-key-editor api-limit-overlay">
        <Dialog
          open
          title="Edit spending limits"
          stepEscape
          onClose={cancel}
          footer={
            <Actions peers>
              <Button disabled={busy} onClick={cancel}>
                Cancel
              </Button>
              <Button variant="primary" disabled={locked} busy={busy} onClick={() => submit()}>
                Save limits
              </Button>
            </Actions>
          }
        >
          <span className="api-limit-provider">
            <AgentLogo agent={profile.agent} size={18} />
            {apiLabel(profile)} · USD · Monitored budget
          </span>
          {!saved && <Notice tone="warning">Key removed. Reopen setup to reconnect.</Notice>}
          {fields}
          <Button
            variant="quiet"
            disabled={busy}
            onClick={() => {
              month("0.00");
              prompt("0.00");
            }}
          >
            Set both limits to zero
          </Button>
          {message && <Notice tone="danger">{message.text}</Notice>}
          {confirm}
        </Dialog>
      </main>
    );
  const editor = (
    <div className="ui-stack">
      <Card title="Connection" status={<Badge>Spending off</Badge>}>
        <div className="api-key-field">
          <TextField
            label={saved ? "Replace API key" : "API key"}
            type="password"
            placeholder={saved ? "Leave blank to keep the saved key" : "Paste a developer key"}
            disabled={busy}
            autoComplete="off"
            spellCheck={false}
            autoCapitalize="none"
            onChange={(e) => {
              key.current = e.currentTarget;
              const text = e.currentTarget.value.trim();
              filled(!!text);
              bad(!!text && !validInferenceKey(provider, text));
            }}
            error={invalid ? "Use a complete developer key without spaces." : undefined}
            help={saved ? undefined : "Use a dedicated inference key. Keep admin credentials separate."}
          />
          {saved && (
            <Actions>
              <Confirm
                label="Remove key"
                danger
                subject={revision}
                disabled={busy || entered || changed}
                question="Remove this key from this computer? Your budget settings will stay."
                onConfirm={() => submit(true)}
              />
            </Actions>
          )}
        </div>
        <CardHelp>Windows encrypts your key. Saving won’t contact {profile.name} or change your other clients.</CardHelp>
      </Card>
      <Card title="Monitored budget" status={<Badge>USD</Badge>}>
        <CardHelp>Only for {profile.name}. Set both amounts to zero to stop new prompts.</CardHelp>
        {fields}
      </Card>
      {message && <Notice tone={message.error ? "danger" : "success"}>{message.text}</Notice>}
      <footer className="agent-footer">
        <Actions>
          <Button disabled={busy} onClick={cancel}>
            Close
          </Button>
          <Button variant="primary" busy={busy} disabled={locked && !busy} onClick={() => submit()}>
            {saved ? (entered ? "Replace key and save" : "Save limits") : "Save key and limits"}
          </Button>
        </Actions>
      </footer>
    </div>
  );
  const chats = (launch || (!claude && !workspace)) && (
    <div className="ui-stack">
      {launch}
      {!claude && !workspace && (
        <CardSection>
          <Actions>
            <Button disabled={busy || entered || changed} onClick={() => previewChat()}>
              Open offline chat
            </Button>
          </Actions>
          <CardHelp>
            Try model selection and simulated billing{view.sampleBudget ? " with a $1 sample budget" : " with your saved limits"}. No real key or provider call.
            Chats stay on this computer.
          </CardHelp>
        </CardSection>
      )}
    </div>
  );
  return (
    <main className="api-key-editor management-content ui-stack" onChange={() => notify(undefined)}>
      <header className="agent-hero">
        <AgentBanner agent={profile.agent} />
        <div className="agent-mark" aria-hidden="true">
          <AgentLogo agent={profile.agent} size={42} />
        </div>
        <div>
          <h3>{apiLabel(profile)}</h3>
          <span>{saved ? "Saved locally · Unverified" : "No key saved"}</span>
        </div>
      </header>
      <div className="api-setup-columns">
        {workspace && chats}
        {editor}
        {confirm}
        {!workspace && chats}
      </div>
    </main>
  );
}
const root = createRoot(document.getElementById("root")!);
async function start() {
  const result = await window.privateApiSetup?.read();
  if (!result) throw Error();
  document.documentElement.dataset.theme = result.theme === "dark" ? "dark" : "light";
  if ("usageKey" in result)
    return root.render(<CloudUsageKey initial={result.usageKey} save={async (input) => (await window.privateApiSetup!.save(input))?.usageKey} />);
  root.render(<Editor initial={result.view} workspace={result.workspace} limitsOnly={result.limitsOnly} reporting={result.reporting} />);
}
// Slow encrypted storage must never leave an invisible modal blocking Settings.
const waiting = window.setTimeout(() => {
  root.render(
    <Dialog open title="Reading API settings…" onClose={() => window.close()}>
      <CardHelp>Checking this computer for saved settings.</CardHelp>
    </Dialog>,
  );
}, 350);
start()
  .finally(() => window.clearTimeout(waiting))
  .catch(() =>
    root.render(
      <Dialog open title="API setup unavailable" onClose={() => window.close()}>
        <Notice tone="danger">Private API setup requires the Windows desktop app and access to your encrypted storage.</Notice>
      </Dialog>,
    ),
  );
