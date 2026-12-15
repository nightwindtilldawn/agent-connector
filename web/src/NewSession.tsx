import { useState, useEffect, useRef } from "react";
import { api, ApiWriteError } from "./api.ts";

type Project = { id: string; name: string };
type Preview = Awaited<ReturnType<typeof api.nativeOptions>>;

// Keep a successful launch separate from discovery. Retry only the lookup,
// never the original launch, if indexing is slow or native setup needs input.
export function NewSession({ projects, initial, open }: { projects: Project[]; initial: string; open: (key: string, title: string) => void }) {
  const [choice, choose] = useState({ id: initial });
  const project = choice.id;
  const [preview, setPreview] = useState<Preview>();
  const [selected, select] = useState("");
  const [name, setName] = useState("");
  const [error, fail] = useState("");
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState<{ key: string }>();

  const mounted = useRef(false);
  const submitted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    const project = choice.id;
    if (!project) return;
    let active = true;
    api.nativeOptions(project).then(
      (data) => {
        if (!active || data.project !== project) return;
        setPreview(data);
        select(data.options.find((x) => !x.disabled)?.id ?? data.options[0]?.id ?? "");
      },
      (e) => {
        if (active) fail(e.message);
      },
    );
    return () => {
      active = false;
    };
  }, [choice]);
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
  const current = projects.some((p) => p.id === project);
  const option = preview?.options.find((x) => x.id === selected);
  const ready = current && preview?.project === project && option && !option.disabled && name.trim() && !busy && !created && !error;
  async function submit() {
    if (!ready || !preview || submitted.current) return;
    submitted.current = true;
    setBusy(true);
    try {
      const result = await api.createNative(preview.token, selected, name.trim());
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
  if (created)
    return (
      <div className="orgForm">
        <p role="status">{error || "Waiting for the native conversation. Complete any setup prompts in the provider window."}</p>
        {error && (
          <button
            type="button"
            className="wb-btn outline"
            onClick={() => {
              fail("");
              setCreated({ ...created });
            }}
          >
            Check again
          </button>
        )}
      </div>
    );
  return (
    <form
      className="orgForm"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <label>
        Project
        <select
          value={project}
          disabled={submitted.current}
          onChange={(e) => {
            choose({ id: e.target.value });
            setPreview(undefined);
            select("");
            fail("");
          }}
        >
          <option value="">Choose a project</option>
          {projects
            .filter((p) => p.id)
            .map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
        </select>
      </label>
      {project && <small>{project}</small>}
      {preview && (
        <>
          <label>
            Provider
            <select value={selected} disabled={submitted.current} onChange={(e) => select(e.target.value)}>
              {preview.options.map((x) => (
                <option key={x.id} value={x.id}>
                  {x.name}
                </option>
              ))}
            </select>
          </label>
          {!option ? (
            <p>No native provider is available.</p>
          ) : option.disabled ? (
            <p role="status">{option.disabled}</p>
          ) : (
            <>
              <label>
                Session name
                <input value={name} disabled={submitted.current} required maxLength={80} onChange={(e) => setName(e.target.value)} />
              </label>
              <p>{option.note}</p>
              <small>Open only a trusted folder. Native plugins and hooks may run. No prompt is sent. Provider Managed charges can apply to messages.</small>
            </>
          )}
        </>
      )}
      {project && !current && <p role="alert">This project is no longer available.</p>}
      {error && <p role="alert">{error}</p>}
      {error && !submitted.current && (
        <button
          type="button"
          className="wb-btn outline"
          onClick={() => {
            setPreview(undefined);
            fail("");
            choose({ id: project });
          }}
        >
          Refresh options
        </button>
      )}
      {project && !preview && !error && <small role="status">Checking project and providers…</small>}
      <button type="submit" className="wb-btn primary" disabled={!ready}>
        {busy ? "Opening session…" : "Create session"}
      </button>
      {busy && <small role="status">Complete any native prompts. Closing this dialog will not cancel the launch.</small>}
    </form>
  );
}
