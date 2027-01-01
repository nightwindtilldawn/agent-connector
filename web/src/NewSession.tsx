import { useState, useEffect, useRef } from "react";
import { api, ApiWriteError } from "./api.ts";
import { claudeAgent } from "../../src/api-routes/claude-agent.ts";
import { providerSelection } from "./native-options.ts";
import { CardSection, CardHelp, Actions, Button, EmptyState, FieldMessage, Notice, Select, StatusItem, StatusList, TextField } from "./ui/index.ts";

type Project = { id: string; name: string };
type Preview = Awaited<ReturnType<typeof api.nativeOptions>>;
type Models = Awaited<ReturnType<typeof api.nativeModels>>["models"];

// Keep a successful launch separate from discovery. Retry only the lookup,
// never the original launch, if indexing is slow or native setup needs input.
export function NewSession({
  projects,
  initial,
  open,
  settingsOpen,
  onCapabilities,
}: {
  projects: Project[];
  initial: string;
  open: (key: string, title: string) => void;
  settingsOpen?: boolean;
  onCapabilities: () => void;
}) {
  const form = useRef<HTMLFormElement>(null);
  const [choice, choose] = useState<{ id: string; recovering?: string }>({ id: initial });
  const project = choice.id;
  const current = projects.some((p) => p.id === project);
  const [preview, setPreview] = useState<Preview>();
  const [selected, select] = useState("");
  const [name, setName] = useState("");
  const [model, setModel] = useState("");
  // Undefined while the provider is asked. Null when it couldn't say: its default still works.
  const [models, setModels] = useState<Models | null>();
  const [launchError, fail] = useState("");
  const [reviewError, failReview] = useState("");
  const error = launchError || reviewError;
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState<{ key: string }>();

  const mounted = useRef(false);
  const submitted = useRef(false);
  // Settings covers the form without unmounting it. On return discard the previous preview, never the
  // chosen project or session name. A launched or uncertain session must stay on its own recovery path.
  function refresh(id: string, recovering?: string) {
    if (submitted.current) return;
    choose({ id, recovering });
    setPreview(undefined);
    select("");
    fail("");
    failReview("");
  }
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    const project = choice.id;
    if (settingsOpen || submitted.current) return;
    if (choice.recovering !== undefined) form.current?.querySelector<HTMLElement>("[name=project]")?.focus();
    if (!project || !current) {
      setPreview(undefined);
      select("");
      return;
    }
    fail("");
    let active = true;
    api.nativeOptions(project).then(
      (data) => {
        if (!active) return;
        if (data.project !== project) return fail("These options belong to another project. Refresh options to try again.");
        setPreview(data);
        select(providerSelection(data.options, choice.recovering));
      },
      (e) => {
        if (active) fail(e.message);
      },
    );
    return () => {
      active = false;
    };
  }, [choice, current, settingsOpen]);
  const option = current && preview?.project === project ? preview.options.find((x) => x.id === selected) : undefined;
  const token = option?.models && !option.disabled ? preview?.token : undefined;
  useEffect(() => {
    setModel("");
    setModels(undefined);
    if (!token) return;
    let active = true;
    api.nativeModels(token, selected).then(
      (data) => {
        if (active) setModels(data.models);
      },
      () => {
        if (active) setModels(null);
      },
    );
    return () => {
      active = false;
    };
  }, [token, selected]);
  // What the client says this session would keep. Any change to the choice asks again.
  const [review, setReview] = useState<Awaited<ReturnType<typeof api.reviewNative>>>();
  const [checking, setChecking] = useState(false);
  const asked = useRef(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the choice isn't read here; any change to it drops the last check
  useEffect(() => {
    asked.current++;
    setReview(undefined);
    // A failed check made no session. A different choice may proceed, but a failed
    // creation still needs fresh options and an uncertain launch stays locked.
    failReview("");
    setChecking(false);
  }, [token, selected, model]);
  const unseen = !!model && !!option?.review && !review;
  async function check() {
    if (!token || checking) return;
    const turn = ++asked.current;
    setChecking(true);
    try {
      const result = await api.reviewNative(token, selected, model);
      if (mounted.current && asked.current === turn) setReview(result);
    } catch (e) {
      if (mounted.current && asked.current === turn) failReview((e as Error).message);
    } finally {
      if (mounted.current && asked.current === turn) setChecking(false);
    }
  }
  const onReady = useRef(open);
  onReady.current = open;
  useEffect(() => {
    if (!created) return;
    const key = created.key;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number;
    const until = Date.now() + 20000;
    async function lookup() {
      try {
        const s = await api.session(key, signal, project);
        if (signal.aborted) return;
        if (s && s.key === key && s.project === project && s.parentKey === undefined) {
          onReady.current(s.key, s.title === name.trim() ? "" : name.trim());
          return;
        }
      } catch {
        if (signal.aborted) return;
      }
      if (Date.now() >= until) {
        fail("Launch unconfirmed. Check native setup and recent sessions. Check again looks for this session without starting another.");
        return;
      }
      timer = window.setTimeout(lookup, 1000);
    }
    void lookup();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [created, project, name]);
  const ready = current && preview?.project === project && option && !option.disabled && name.trim() && !busy && !created && !error;
  async function submit() {
    if (!ready || !preview || submitted.current) return;
    if (unseen) return check();
    submitted.current = true;
    setBusy(true);
    try {
      const result = await api.createNative(preview.token, selected, name.trim(), model || undefined, review?.id);
      if (mounted.current) setCreated(result);
    } catch (e) {
      if (!mounted.current) return;
      if (e instanceof ApiWriteError && e.code === "not-started") {
        submitted.current = false;
        fail(e.message);
      } else fail((e as Error).message + " Check recent sessions before opening another.");
    } finally {
      if (mounted.current) setBusy(false);
    }
  }
  const apiChat = window.agentConnector?.openApiChat;
  async function openPrivate(provider: string) {
    if (!apiChat || submitted.current || busy) return;
    setBusy(true);
    fail("");
    try {
      if (!(await apiChat(provider))) throw Error();
    } catch {
      fail("Couldn’t open the private conversation window.");
    } finally {
      if (mounted.current) setBusy(false);
    }
  }
  if (created)
    return (
      <div className="orgForm">
        <p role="status">{error || "Waiting for the native conversation. Complete any setup prompts in the provider window."}</p>
        {error && (
          <Button
            onClick={() => {
              fail("");
              setCreated({ ...created });
            }}
          >
            Check again
          </Button>
        )}
      </div>
    );
  return (
    <form
      ref={form}
      className="ui-stack"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      {apiChat && (
        <CardSection>
          <Actions>
            <Button disabled={busy} onClick={() => openPrivate("openai-api")}>
              GPT · API
            </Button>
            <Button disabled={busy} onClick={() => openPrivate("claude-agent")}>
              Claude Agent · API
            </Button>
          </Actions>
          <CardHelp>Open or resume a private API conversation. The project settings below apply only to native sessions.</CardHelp>
        </CardSection>
      )}
      <Select label="Project" name="project" value={project} disabled={submitted.current} help={project} onChange={(e) => refresh(e.target.value)}>
        <option value="">Choose a project</option>
        {project && !current && (
          <option disabled value={project}>
            Project no longer available
          </option>
        )}
        {projects
          .filter((p) => p.id)
          .map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
      </Select>
      {current && preview && (
        <>
          {preview.options.length > 0 && (
            <Select label="Provider" name="provider" value={selected} disabled={submitted.current} onChange={(e) => select(e.target.value)}>
              {!selected && <option value="">Choose a provider</option>}
              {preview.options.map((x) => (
                <option key={x.id} value={x.id}>
                  {x.name}
                </option>
              ))}
              {!apiChat && (
                <option disabled value={claudeAgent.id}>
                  {claudeAgent.name} · API (live requests off)
                </option>
              )}
            </Select>
          )}
          {(!preview.options.length || option?.disabled) && (
            <EmptyState
              action={
                <>
                  <Button
                    subject={JSON.stringify(["capabilities", project, selected])}
                    onClick={() => {
                      refresh(project, selected);
                      onCapabilities();
                    }}
                  >
                    Check capabilities
                  </Button>
                  <Button subject={JSON.stringify(["options", project, selected])} onClick={() => refresh(project, selected)}>
                    Refresh options
                  </Button>
                </>
              }
            >
              <span role="status">
                {option?.disabled ||
                  (apiChat
                    ? "No native provider is available. Use an API conversation above."
                    : `No native provider is available. Live API requests for ${claudeAgent.name} are off.`)}
              </span>
              <br />
              Returning from Settings checks this project again.
            </EmptyState>
          )}
          {option && !option.disabled && (
            <>
              {option.models && (
                <Select
                  label="Model"
                  value={model}
                  disabled={submitted.current}
                  onChange={(e) => setModel(e.target.value)}
                  help={
                    models === undefined
                      ? `Asking ${option.name} for its models…`
                      : models === null
                        ? `${option.name} didn't return its models. The session will use its default.`
                        : model
                          ? (models.find((m) => m.id === model)?.description ?? `Model ID: ${model}`)
                          : `Uses the default set in ${option.name}.`
                  }
                >
                  <option value="">Default</option>
                  {models?.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name}
                    </option>
                  ))}
                </Select>
              )}
              {model && option.modelNote && <FieldMessage tone="warning">{option.modelNote}</FieldMessage>}
              <TextField label="Session name" value={name} disabled={submitted.current} required maxLength={80} onChange={(e) => setName(e.target.value)} />
              {review && (
                <Notice tone={review.rows.some((r) => r.caution) ? "warning" : "info"} title={`This session will keep these ${option.name} settings`}>
                  <StatusList wrap>
                    {review.rows.map((r, i) => (
                      <StatusItem key={i} tone={r.caution ? "warning" : "neutral"} label={r.label} value={r.value} />
                    ))}
                  </StatusList>
                </Notice>
              )}
              <p>{option.note}</p>
              <small>Open only a trusted folder. Native plugins and hooks may run. No prompt is sent. Provider Managed charges can apply to messages.</small>
            </>
          )}
        </>
      )}
      {project && !current && <p role="alert">This project is no longer available.</p>}
      {error && <Notice tone="danger">{error}</Notice>}
      <Actions>
        {current && error && !submitted.current && (
          <Button subject={JSON.stringify(["options", project, selected])} onClick={() => refresh(project, selected)}>
            Refresh options
          </Button>
        )}
        <Button type="submit" variant="primary" disabled={!ready || checking}>
          {busy ? "Opening session…" : checking ? "Checking settings…" : unseen ? "Check settings" : "Create session"}
        </Button>
      </Actions>
      {project && current && !preview && !error && <small role="status">Checking project and providers…</small>}
      {unseen && !error && (
        <small role="status">
          {checking ? `Asking ${option?.name}…` : `Checking starts ${option?.name} in this project to read its settings. It creates no session.`}
        </small>
      )}
      {busy && <small role="status">Complete any native prompts. Closing this dialog will not cancel the launch.</small>}
    </form>
  );
}
