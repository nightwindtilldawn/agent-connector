// Settings → Messaging: two switches that act at once, then subpages for what
// needs more room (permissions, limits, data and privacy), each opened from
// the overview and left by the header's back button. The policy's numbers are
// saved explicitly, a page at a time, through the same policy route as before;
// everything else goes through the existing messaging routes unchanged.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { MessagingPolicy, ContactPreview, ProjectConsent } from "../../src/messaging/workbench-types.ts";
import { api, messaging, type Session } from "./api.ts";
import { AccessPage, type Act, type PermissionData, PairsPage, ProjectsPage } from "./MessagingPermissions.tsx";
import { ReadinessPage } from "./MessagingReadiness.tsx";
import type { Subpage } from "./Settings.tsx";
import { Confirm, Group, NavRow, SettingRow, Switch, type Tone, uiTone } from "./settingsParts.tsx";
import { Actions, Button, RefreshButton, FieldMessage, FolderField, Notice } from "./ui/index.ts";

type PolicyKey = Exclude<keyof MessagingPolicy, "schema" | "enabled" | "firstContactApproval">;
type Controls = { policy: MessagingPolicy; bounds: Record<PolicyKey, { min: number; max: number }> };

/** Each number as the user sets it: its unit, its scale from the stored value, and what it does. */
const FIELDS: Record<PolicyKey, { label: string; help: string; unit: string; scale: number; whole: boolean }> = {
  exchangeBudget: {
    label: "Messages per exchange",
    help: "An exchange stops after this many agent messages. You can extend one from Messages.",
    unit: "messages",
    scale: 1,
    whole: true,
  },
  sendsPerMinute: {
    label: "Send rate",
    help: "How many messages one session may send in a minute. More are refused until the minute passes.",
    unit: "per minute",
    scale: 1,
    whole: true,
  },
  heldExpiryMs: {
    label: "Approval timeout",
    help: "A message waiting for your approval is declined after this long.",
    unit: "minutes",
    scale: 60_000,
    whole: false,
  },
  maxChars: {
    label: "Maximum length",
    help: "Longer messages are refused. A recipient's agent may accept less.",
    unit: "characters",
    scale: 1,
    whole: true,
  },
  contentRetentionDays: {
    label: "Keep message text",
    help: "Message text is cleared after this many days.",
    unit: "days",
    scale: 1,
    whole: true,
  },
  metadataRetentionDays: {
    label: "Keep delivery records",
    help: "Who sent what to whom, when, and what happened, without the text. At least as long as the text.",
    unit: "days",
    scale: 1,
    whole: true,
  },
};

type Page = "overview" | "projects" | "pairs" | "access" | "tools" | "limits" | "data";
const TITLES: Record<Exclude<Page, "overview">, string> = {
  projects: "Projects and directions",
  pairs: "Session pairs",
  access: "Agent access",
  tools: "Agent tools",
  limits: "Limits",
  data: "Data & privacy",
};

const read = async () => {
  const [controls, projects, pairs, access, cleanup, contact, sessions] = await Promise.all([
    messaging.get<Controls>("policy"),
    messaging.get<Pick<PermissionData, "registered" | "directions">>("projects"),
    messaging.get<Pick<PermissionData, "pairs">>("pairs"),
    messaging.get<Pick<PermissionData, "revocations">>("access"),
    messaging.get<{ pending: number }>("cleanup"),
    messaging.get<{ manual: PermissionData["manual"]; selections: ProjectConsent[] }>("contact"),
    // The workbench's own session list, to name the sessions a record holds; without it, records still show.
    api.sessions().catch(() => [] as Session[]),
  ]);
  return { ...controls, ...projects, ...pairs, ...access, ...cleanup, ...contact, sessions };
};
type Data = Awaited<ReturnType<typeof read>>;

const num = (n: number) => n.toLocaleString(undefined, { maximumFractionDigits: 2 });
const plural = (n: number, one: string, many = `${one}s`) => `${num(n)} ${n === 1 ? one : many}`;

export function MessagingSettings({ onSubpage, initialTarget }: { onSubpage: (s: Subpage | null) => void; initialTarget?: string }) {
  const requested = useRef(initialTarget);
  const [data, setData] = useState<Data | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: Tone; text: string } | null>(null);
  const [page, setPage] = useState<Page>("overview");
  // A page with unsaved numbers keeps you on it until they're saved or discarded.
  const dirty = useRef(false);
  const [held, setHeld] = useState(false);
  const load = useCallback(async () => setData(await read()), []);
  useEffect(() => {
    load().catch((e) => setNotice({ tone: "danger", text: e.message }));
  }, [load]);
  useEffect(() => {
    if (notice?.tone !== "ok") return;
    const t = window.setTimeout(() => setNotice(null), 4000);
    return () => clearTimeout(t);
  }, [notice]);
  // The overview row a subpage was opened from takes the focus back when you return.
  const cameFrom = useRef<Page | null>(null);
  const open = useCallback((to: Page) => {
    setNotice(null);
    setHeld(false);
    if (to !== "overview") cameFrom.current = to;
    setPage(to);
  }, []);
  // A directory visit remounts this editor after the current page's leave guard.
  // Resolve only known subpages and never activate a setting or a submit button.
  useEffect(() => {
    if (!data || !requested.current) return;
    const next = (Object.keys(TITLES) as Exclude<Page, "overview">[]).find((id) => "ms-open-" + id === requested.current);
    requested.current = undefined;
    if (next && page === "overview") open(next);
  }, [data, open, page]);
  useEffect(() => {
    if (page !== "overview" || !cameFrom.current) return;
    document.getElementById(`ms-open-${cameFrom.current}`)?.focus();
    cameFrom.current = null;
  }, [page]);
  const canLeave = useCallback(() => {
    if (!dirty.current) return true;
    setHeld(true);
    return false;
  }, []);
  useEffect(() => {
    onSubpage(
      page === "overview"
        ? null
        : {
            title: TITLES[page],
            back: () => {
              if (canLeave()) open("overview");
            },
            canLeave,
          },
    );
  }, [page, onSubpage, open, canLeave]);
  useEffect(() => () => onSubpage(null), [onSubpage]);
  const onDirty = useCallback((d: boolean) => {
    dirty.current = d;
    if (!d) setHeld(false);
  }, []);

  const act: Act = async (route, body, success) => {
    setBusy(true);
    setNotice(null);
    try {
      const result = await messaging.post<{ pending?: number; cleared?: number }>(route, body);
      setNotice({
        tone: result.pending ? "warn" : "ok",
        text:
          result.pending === undefined
            ? success
            : `${result.cleared === undefined ? "" : `${plural(result.cleared, "journal copy", "journal copies")} cleared. `}${plural(result.pending, "channel cleanup")} pending.`,
      });
      await load();
      return true;
    } catch (e) {
      setNotice({ tone: "danger", text: (e as Error).message });
      return false;
    } finally {
      setBusy(false);
    }
  };

  if (!data)
    return (
      <div className="ms-page">
        {notice ? (
          <Notice
            tone="danger"
            actions={
              <RefreshButton
                label="Retry access settings"
                busy={busy}
                onClick={async () => {
                  setBusy(true);
                  try {
                    await load();
                    setNotice(null);
                  } catch (e) {
                    setNotice({ tone: "danger", text: e instanceof Error ? e.message : String(e) });
                  } finally {
                    setBusy(false);
                  }
                }}
              />
            }
          >
            {notice.text}
          </Notice>
        ) : (
          <p role="status" className="ui-footnote">
            Loading messaging settings…
          </p>
        )}
      </div>
    );

  const p = data.policy;
  const status = notice && (
    <div className="ms-status">
      <Notice tone={uiTone(notice.tone)}>{notice.text}</Notice>
    </div>
  );
  const policyPage = (groups: FormGroup[]) => (
    <PolicyForm
      key={groups[0].id}
      groups={groups}
      policy={p}
      bounds={data.bounds}
      held={held}
      onDirty={onDirty}
      save={(change) => act("policy", change, "Saved.")}
    />
  );

  if (page === "projects")
    return (
      <>
        {status}
        <ProjectsPage data={data} act={act} busy={busy} />
      </>
    );
  if (page === "pairs")
    return (
      <>
        {status}
        <PairsPage data={data} sessions={data.sessions} act={act} busy={busy} />
      </>
    );
  if (page === "access")
    return (
      <>
        {status}
        <AccessPage data={data} sessions={data.sessions} act={act} busy={busy} />
      </>
    );
  if (page === "tools") return <ReadinessPage />;
  if (page === "limits")
    return (
      <>
        {status}
        {policyPage(LIMIT_GROUPS)}
      </>
    );
  if (page === "data")
    return (
      <>
        {status}
        {policyPage(RETENTION_GROUPS)}
        <div className="ms-page ms-page-tail">
          <Group
            id="ms-purge"
            title="Purge message text"
            help="Clears the text of every message kept here now, and declines approvals still waiting. Delivery records stay. Copies in agents' own transcripts, or held by their providers, can't be recalled."
          >
            <div className="ms-actions start">
              <Confirm
                label="Purge message text…"
                question="Clear all retained message text now? This can't be undone."
                confirmLabel="Purge"
                danger
                disabled={busy}
                onConfirm={() => act("purge", { confirmed: true }, "Message text purged.")}
              />
            </div>
          </Group>
          <Group
            id="ms-cleanup"
            title="Cleanup"
            tone={data.pending > 0 ? "warn" : undefined}
            help={
              data.pending > 0
                ? `${plural(data.pending, "channel cleanup")} pending. The journal text was cleared. Retry when the channel files are available.`
                : "No channel cleanups pending."
            }
          >
            {data.pending > 0 && (
              <div className="ms-actions start">
                <Button type="button" disabled={busy} onClick={() => act("cleanup", {}, "Cleanup retried.")}>
                  Retry cleanup
                </Button>
              </div>
            )}
          </Group>
        </div>
      </>
    );

  const minutes = p.heldExpiryMs / 60_000;
  return (
    <div className="ms-page">
      {status}
      <div className="ui-rows">
        <SettingRow
          id="ms-enabled"
          label="Agent messaging"
          help="Agent sessions can send each other messages, within the permissions and limits below. Off: every agent send is refused."
        >
          <Switch
            checked={p.enabled}
            state
            labelledBy="ms-enabled"
            describedBy="ms-enabled-help"
            disabled={busy}
            onChange={(on) => act("policy", { enabled: on }, on ? "Agent messaging is on." : "Agent messaging is off.")}
          />
        </SettingRow>
        <SettingRow
          id="ms-first-contact"
          label="Require first-contact approval"
          help="Ask about each new pair unless you allow contact within a project. Manage individual exceptions under Session pairs."
        >
          <Switch
            checked={p.firstContactApproval}
            state
            labelledBy="ms-first-contact"
            describedBy="ms-first-contact-help"
            disabled={busy}
            onChange={(on) =>
              act("policy", { firstContactApproval: on }, on ? "First contact now needs your approval." : "First contact no longer needs approval.")
            }
          />
        </SettingRow>
      </div>
      <ContactSettings key={String(p.firstContactApproval)} enabled={p.firstContactApproval} selections={data.selections} act={act} busy={busy} />
      <Group id="ms-permissions" title="Permissions" help="Who may message whom. Checked again before every message.">
        <NavRow
          id="ms-open-projects"
          label="Projects and directions"
          summary={
            data.registered.length ? `${plural(data.registered.length, "project")} · ${plural(data.directions.length, "direction")}` : "No projects registered"
          }
          onOpen={() => open("projects")}
        />
        <NavRow
          id="ms-open-pairs"
          label="Session pairs"
          summary={data.pairs.length ? `${num(data.pairs.length)} approved` : "None approved"}
          onOpen={() => open("pairs")}
        />
        <NavRow
          id="ms-open-access"
          label="Agent access"
          summary={data.revocations.length ? `${num(data.revocations.length)} revoked` : "No sessions or agents revoked"}
          tone={data.revocations.length ? "warning" : undefined}
          onOpen={() => open("access")}
        />
      </Group>
      <Group id="ms-connection" title="Connection">
        <NavRow id="ms-open-tools" label="Agent tools" summary="Which sessions have Agent Connector's tools loaded" onOpen={() => open("tools")} />
      </Group>
      <Group id="ms-limits" title="Limits">
        <NavRow
          id="ms-open-limits"
          label="Communication limits, approval and size"
          summary={`${plural(p.exchangeBudget, "message")} per exchange · ${num(p.sendsPerMinute)} per minute · approvals wait ${plural(minutes, "minute")} · up to ${plural(p.maxChars, "character")}`}
          onOpen={() => open("limits")}
        />
      </Group>
      <Group id="ms-data" title="Data & privacy">
        <NavRow
          id="ms-open-data"
          label="Retention, purge and cleanup"
          summary={`Text kept ${plural(p.contentRetentionDays, "day")} · records ${plural(p.metadataRetentionDays, "day")}${
            data.pending > 0 ? ` · ${plural(data.pending, "cleanup")} pending` : ""
          }`}
          tone={data.pending > 0 ? "warning" : undefined}
          onOpen={() => open("data")}
        />
      </Group>
    </div>
  );
}

type FormGroup = { id: string; title: string; help: string; keys: PolicyKey[] };
const LIMIT_GROUPS: FormGroup[] = [
  {
    id: "ms-communication",
    title: "Communication limits",
    help: "How much agents can send. Every limit is checked before a message goes out.",
    keys: ["exchangeBudget", "sendsPerMinute"],
  },
  { id: "ms-approval", title: "Approval", help: "Messages that wait for you at first contact.", keys: ["heldExpiryMs"] },
  { id: "ms-size", title: "Message size", help: "The longest message an agent may send.", keys: ["maxChars"] },
];
const RETENTION_GROUPS: FormGroup[] = [
  {
    id: "ms-retention",
    title: "Retention",
    help: "How long Agent Connector keeps messages on this PC. Older ones are cleared once a day.",
    keys: ["contentRetentionDays", "metadataRetentionDays"],
  },
];

/**
 * Some of the policy's numbers, grouped by purpose, saved together: they're drafts until Save, with Discard to
 * go back, the problems shown at each field, and a footer that stays in view while anything is unsaved.
 */
function PolicyForm({
  groups,
  policy,
  bounds,
  held,
  onDirty,
  save,
}: {
  groups: FormGroup[];
  policy: MessagingPolicy;
  bounds: Controls["bounds"];
  held: boolean;
  onDirty: (dirty: boolean) => void;
  save: (change: Partial<Record<PolicyKey, number>>) => Promise<boolean>;
}) {
  const keys = useMemo(() => groups.flatMap((g) => g.keys), [groups]);
  const stored = useCallback((k: PolicyKey) => String(Math.round((policy[k] / FIELDS[k].scale) * 100) / 100), [policy]);
  const fresh = useCallback(() => Object.fromEntries(keys.map((k) => [k, stored(k)])) as Record<PolicyKey, string>, [keys, stored]);
  const [draft, setDraft] = useState(fresh);
  const [state, setState] = useState<"idle" | "saving" | "saved" | "error">("idle");
  const changed = keys.filter((k) => draft[k] !== stored(k));
  const dirty = changed.length > 0;
  // A policy changed elsewhere refreshes the fields you haven't touched.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only when the stored policy changes
  useEffect(() => {
    if (!dirty) setDraft(fresh());
  }, [policy]);
  useEffect(() => onDirty(dirty), [dirty, onDirty]);
  useEffect(() => () => onDirty(false), [onDirty]);
  useEffect(() => {
    if (state !== "saved") return;
    const t = window.setTimeout(() => setState("idle"), 2500);
    return () => clearTimeout(t);
  }, [state]);

  const problem = (k: PolicyKey): string | null => {
    const raw = draft[k].trim();
    const f = FIELDS[k];
    if (!raw) return "Enter a value.";
    const v = Number(raw);
    if (!Number.isFinite(v)) return "Enter a number.";
    if (f.whole && !Number.isInteger(v)) return "Use a whole number.";
    const scaled = v * f.scale;
    if (Math.abs(scaled - Math.round(scaled)) > 1e-6) return "Too precise.";
    const b = bounds[k];
    if (Math.round(scaled) < b.min || Math.round(scaled) > b.max) return `Between ${num(b.min / f.scale)} and ${num(b.max / f.scale)}.`;
    if (k === "metadataRetentionDays") {
      const text = keys.includes("contentRetentionDays") ? Number(draft.contentRetentionDays) : policy.contentRetentionDays;
      if (Number.isFinite(text) && v < text) return "Can't be shorter than message text.";
    }
    return null;
  };
  const invalid = keys.some((k) => problem(k));
  const submit = async () => {
    if (!dirty || invalid) return;
    setState("saving");
    const change = Object.fromEntries(changed.map((k) => [k, Math.round(Number(draft[k]) * FIELDS[k].scale)]));
    setState((await save(change)) ? "saved" : "error");
  };

  return (
    <form
      className="ms-page ms-form"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      {groups.map((g) => (
        <Group key={g.id} id={g.id} title={g.title} help={g.help}>
          {g.keys.map((k) => {
            const f = FIELDS[k];
            const id = `ms-field-${k}`;
            const issue = problem(k);
            return (
              <div key={k} className="ui-row">
                <div className="ui-row-text">
                  <label className="ui-row-label" htmlFor={id}>
                    {f.label}
                  </label>
                  <span className="ui-row-help" id={`${id}-help`}>
                    {f.help}
                  </span>
                  {issue && (
                    <FieldMessage id={`${id}-error`} tone="danger">
                      {issue}
                    </FieldMessage>
                  )}
                </div>
                <div className="ui-row-control ui-number">
                  <input
                    id={id}
                    className="ui-input"
                    inputMode={f.whole ? "numeric" : "decimal"}
                    value={draft[k]}
                    aria-invalid={!!issue}
                    aria-describedby={`${id}-help${issue ? ` ${id}-error` : ""} ${id}-range`}
                    onChange={(e) => {
                      const value = e.target.value;
                      setDraft((d) => ({ ...d, [k]: value }));
                      if (state !== "saving") setState("idle");
                    }}
                  />
                  <span className="ui-number-unit">{f.unit}</span>
                  <span className="ui-number-range" id={`${id}-range`}>
                    {num(bounds[k].min / f.scale)}–{num(bounds[k].max / f.scale)}
                  </span>
                </div>
              </div>
            );
          })}
        </Group>
      ))}
      {(dirty || state !== "idle") && (
        <div className={`ms-footer ${held ? "held" : ""}`}>
          <span className="ms-footer-status" role={state === "error" ? "alert" : "status"}>
            {state === "saving"
              ? "Saving…"
              : state === "saved"
                ? "Saved."
                : state === "error"
                  ? "Not saved: see the message above."
                  : held
                    ? "Save or discard your changes first."
                    : invalid
                      ? "Fix the highlighted values to save."
                      : plural(changed.length, "unsaved change")}
          </span>
          {dirty && (
            <span className="ms-actions">
              <Button
                type="button"
                disabled={state === "saving"}
                onClick={() => {
                  setDraft(fresh());
                  setState("idle");
                }}
              >
                Discard
              </Button>
              <Button type="submit" variant="primary" disabled={state === "saving" || invalid}>
                {state === "saving" ? "Saving…" : "Save changes"}
              </Button>
            </span>
          )}
        </div>
      )}
    </form>
  );
}

function ContactSettings({ enabled, selections, busy, act }: { enabled: boolean; selections: ProjectConsent[]; busy: boolean; act: Act }) {
  const [path, setPath] = useState("");
  const [preview, setPreview] = useState<ContactPreview | null>(null);
  const [error, setError] = useState("");
  const [checking, setChecking] = useState(false);
  return (
    <Group
      id="ms-consent"
      title="Allow first contact within selected projects"
      help={
        enabled
          ? "Only ordinary messages qualify. Existing access, billing and exchange limits still apply."
          : "Project consent and Ask again are inactive until you require first-contact approval. You can still remove a selection."
      }
    >
      <ul className="ms-list">
        {selections.map((p) => (
          <li key={p.revision} className="ms-item ms-item-row">
            <span style={{ overflowWrap: "anywhere" }}>
              {p.kind === "git" ? "Git" : "Registered folder"} · {p.root}
            </span>
            <Confirm
              label="Remove"
              question="End project consent? Explicit pair approvals remain."
              disabled={busy}
              onConfirm={() => act("contact", { action: "remove", revision: p.revision }, "Project consent removed.")}
            />
          </li>
        ))}
      </ul>
      {!preview ? (
        <form
          className="ms-add"
          onSubmit={async (e) => {
            e.preventDefault();
            setChecking(true);
            setError("");
            try {
              setPreview(await messaging.post<ContactPreview>("contact", { action: "preview", path }));
            } catch (e) {
              setError((e as Error).message);
            } finally {
              setChecking(false);
            }
          }}
        >
          <FolderField
            label="Git or registered folder path"
            className="ms-field grow"
            value={path}
            disabled={!enabled || busy || checking}
            error={error || undefined}
            onChange={(e) => setPath(e.target.value)}
          />
          <Button type="submit" busy={checking} disabled={!checking && (!enabled || busy || !path.trim())}>
            Review project
          </Button>
        </form>
      ) : (
        <div className="ms-panel" style={{ overflowWrap: "anywhere" }}>
          <p>
            Allow eligible sessions in{" "}
            <strong>
              {preview.kind === "git" ? "Git" : "Registered folder"} · {preview.root}
            </strong>{" "}
            to message one another without asking about each new pair? This includes future top-level sessions, even ones started by an agent. You won’t get a
            first-contact alert when they join.
          </p>
          <p>
            New linked worktrees can join automatically. Removing a nested registration or Git boundary can bring sessions under this project. Messages may
            start turns and incur charges under existing billing rules. This grants no task, tool or execution permissions.
          </p>
          <p>
            Replacing the project root or shared Git metadata requires new consent. Temporary identity check failures suspend automatic consent until
            verification succeeds. {preview.kind === "folder" && "Unregistering this folder ends consent. Registering it again requires new confirmation."}
          </p>
          <Actions align="end">
            <Button disabled={busy} onClick={() => setPreview(null)}>
              Cancel
            </Button>
            <Button
              variant="primary"
              disabled={busy || !enabled}
              onClick={async () => {
                if (await act("contact", { action: "add", confirmed: true, confirmation: preview.confirmation }, "Project consent added.")) setPath("");
                setPreview(null);
              }}
            >
              Allow first contact
            </Button>
          </Actions>
        </div>
      )}
    </Group>
  );
}
