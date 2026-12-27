import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Board, DesignationCandidate, DesignationView, ScopeRequest, ScopeSummary } from "../../src/api-types.ts";
import { api, projectName } from "./api.ts";
import { rolesFor, rolesSupported } from "./roles-view.ts";
import { reviewScope, applyReviewedScope } from "./scope-actions.ts";
import { shortIds } from "./short-ids.ts";
import {
  Actions,
  Button,
  Card,
  CardSection,
  ChevronRightIcon,
  CopyField,
  Dialog,
  Disclosure,
  IconButton,
  InfoIcon,
  Notice,
  PlusIcon,
  Select,
  Spinner,
} from "./ui/index.ts";
import "./scope-controls.css";

type Stream = { id: string; project: string; name: string; state: string };
type Grant = DesignationView & { verified?: boolean };
type Names = {
  identity: (key: string) => string;
  titleOf: (key: string) => string;
  face: (key: string) => ReactNode;
  provider: (key: string) => string;
};
type Project = Names & { board: Board; project: string };
type ScopeProps = Project & {
  streams: Stream[];
  task?: string;
  scope?: string;
  inspect: (task: string) => void;
  refresh: () => void;
};

function sessionTitle(names: Names, key: string, fallback?: string | null) {
  const title = names.titleOf(key);
  return title && title !== key ? title : fallback || "Untitled session · " + shortIds([key])(key);
}

function eligibility(d: Grant) {
  if (d.verified === false) return "Project unverified";
  if (!d.actions.length) return "No available actions";
  return d.actions
    .filter((a) => !a.usable)
    .map((a) => a.action + (a.usable === null ? " unverified" : " unavailable" + (a.requires ? " · needs " + a.requires + " identity" : "")))
    .join(", ");
}

function Person({ names, session, role, fallback }: { names: Names; session: string; role?: string; fallback?: string | null }) {
  return (
    <span className="wb-role-person">
      <span className="wb-role-mark" aria-hidden="true">
        {names.face(session)}
      </span>
      <span>
        <strong>{role || sessionTitle(names, session, fallback)}</strong>
        <span className="wb-role-meta">
          {names.provider(session)}
          {role && " · " + sessionTitle(names, session, fallback)}
        </span>
      </span>
    </span>
  );
}

function RoleRow({ grant, names, open }: { grant: Grant; names: Names; open: () => void }) {
  const reason = eligibility(grant);
  return (
    <Button wrap className="wb-role-row" variant="quiet" aria-haspopup="dialog" subject={grant.id} onClick={open}>
      <span>
        <Person names={names} session={grant.session} role={grant.label} />
        {reason && <span className="wb-role-meta">{reason}</span>}
      </span>
      <ChevronRightIcon />
    </Button>
  );
}

function RoleDetails({ grant, names }: { grant: Grant; names: Names }) {
  const reason = eligibility(grant);
  return (
    <>
      <Person names={names} session={grant.session} role={grant.label} />
      <CopyField key={grant.session} value={grant.session} label="Session key" />
      {reason && <Notice tone="warning">{reason}</Notice>}
      {grant.actions.length > 0 && <div>Actions · {grant.actions.map((a) => a.action).join(", ")}</div>}
      <span className="wb-role-meta">Agent Connector checks eligibility on every action.</span>
    </>
  );
}

/** Project grants stay read-only here. Their management surface is the project's own settings. */
export function ProjectRoles(props: Project) {
  const { board, project } = props;
  const [details, show] = useState<string>();
  const heading = useRef<HTMLHeadingElement>(null);
  if (!project) return null;
  const grants = rolesSupported(board) ? board.designations.filter((d) => d.project === project && d.state === "live") : null;
  const selected = grants?.find((d) => d.id === details);
  const close = () => show(undefined);
  return (
    <div className="wb-roles wb-project-roles">
      <div className="wb-role-head">
        <h3 tabIndex={-1} ref={heading}>
          Project roles
        </h3>
        <IconButton label="How role scopes work" icon={<InfoIcon />} onClick={() => show("help")} />
      </div>
      <span className="wb-role-meta">These roles apply to project tasks only.</span>
      {grants === null ? (
        <Notice tone="warning">Roles unavailable</Notice>
      ) : !grants.length ? (
        <span className="wb-role-meta">No live project roles</span>
      ) : (
        grants.map((d) => <RoleRow key={d.id} grant={d} names={props} open={() => show(d.id)} />)
      )}
      <Dialog
        open={!!details}
        className="wb-role-dialog"
        title={details === "help" ? "How role scopes work" : "Project role"}
        onClose={close}
        returnFocus={heading}
        footer={<Button onClick={close}>Done</Button>}
      >
        {details === "help" ? (
          <>
            <div>
              <strong>Workstream roles</strong>
              <div>Only tasks delegated to that workstream use its leader and reviewers. Moving a task or session does not change its authority.</div>
            </div>
            <div>
              <strong>Project roles</strong>
              <div>These apply only to tasks delegated to the project. Agent Connector checks eligibility on each action.</div>
            </div>
          </>
        ) : (
          <>
            <Disclosure summary={"Project · " + projectName(project)}>
              <CopyField label="Project path" value={project} />
            </Disclosure>
            {selected ? <RoleDetails grant={selected} names={props} /> : <Notice tone="warning">This project role is no longer listed.</Notice>}
          </>
        )}
      </Dialog>
    </div>
  );
}

const review = { grant: "Review assignment", remove: "Review removal", delegate: "Review delegation", suspend: "Review suspension" };
const confirm = { grant: "Confirm assignment", remove: "Confirm removal", delegate: "Confirm delegation", suspend: "Confirm suspension" };
const updated = { grant: "Role assigned", remove: "Role removed", delegate: "Delegation changed", suspend: "Scope suspended" };

function errorText(e: unknown) {
  return e instanceof Error ? e.message : "Check the current scope before trying again.";
}

function ScopeReview({
  preview,
  names,
  role,
  candidate,
  name,
  inspect,
}: {
  preview: ScopeSummary;
  names: Names;
  role?: string;
  candidate?: DesignationCandidate;
  name: (id: string) => string;
  inspect: (task: string) => void;
}) {
  const { request, affected, work, blocked } = preview;
  return (
    <>
      {request.kind === "grant" && request.session && (
        <>
          <Card
            title={sessionTitle(names, request.session, candidate?.title)}
            mark={
              <span className="wb-role-mark" aria-hidden="true">
                {names.face(request.session)}
              </span>
            }
          >
            <span className="wb-role-meta">{names.provider(request.session)}</span>
            <Disclosure summary="Session identity">
              <CopyField label="Session key" value={request.session} />
            </Disclosure>
            <CardSection>
              <div>
                <strong>{role ?? request.role}</strong> · {preview.actions.join(", ")}
              </div>
            </CardSection>
          </Card>
          <span className="wb-role-meta">This changes the workstream role only. Task assignments and project roles stay the same.</span>
        </>
      )}
      {affected.map((d) => (
        <Notice key={d.id} tone="warning" title={(request.kind === "grant" ? "Replaces " : "Ends ") + d.role}>
          <Person names={names} session={d.session} />
          <Disclosure summary="Session identity">
            <CopyField label="Session key" value={d.session} />
          </Disclosure>
          {d.offers.length} open offers · {d.reviews.length} active reviews
        </Notice>
      ))}
      {work.map((w) => (
        <div key={w.generation}>
          <strong>{w.title}</strong> · {w.task} · Rev {w.revision} · From {name(w.from)}
          {w.open.length > 0 && <div>{w.open.map((x) => x.kind).join(", ")}</div>}
          {blocked && (
            <Button wrap variant="quiet" subject={w.generation} onClick={() => inspect(w.task)}>
              Inspect task
            </Button>
          )}
        </div>
      ))}
      {blocked ? (
        <Notice tone="warning">Resolve active work in the task inspector before changing delegation.</Notice>
      ) : request.kind === "suspend" ? (
        <Notice tone="warning">
          Ends grants and offers, closes requests and reviews, and makes pending proposals stale. Claims remain available for release or revocation. Restoring
          the scope requires fresh authorization.
        </Notice>
      ) : request.kind === "delegate" ? (
        <div>Advances the task revision. Only the destination scope will apply.</div>
      ) : (
        !!affected.length && <div>Ending a role closes its open work. Existing verdicts remain subject to current confirmation checks.</div>
      )}
    </>
  );
}

export function ScopeControls(props: ScopeProps) {
  const { board, project, task, scope, streams, inspect, refresh, identity } = props;
  const [preview, set] = useState<ScopeSummary>();
  const [error, fail] = useState("");
  const [notice, say] = useState("");
  const [busy, wait] = useState(false);
  const pending = useRef<ScopeRequest | undefined>(undefined);
  const [candidates, list] = useState<DesignationCandidate[] | null>(null);
  const [choosing, show] = useState(false);
  const [removing, remove] = useState<string>();
  const [session, choose] = useState("");
  const [role, select] = useState("");
  const [dest, target] = useState<string>();
  const [loading, loadSessions] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const top = useRef<HTMLDivElement>(null);
  const problem = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!loading) return;
    const controller = new AbortController();
    const { signal } = controller;
    api
      .designationCandidates(project, signal)
      .then((result) => {
        if (signal.aborted) return;
        if (result.project !== project) throw new Error("Project changed. Check the session list again.");
        list(result.candidates);
        loadSessions(false);
      })
      .catch((e) => {
        if (!signal.aborted) {
          fail(errorText(e));
          loadSessions(false);
        }
      });
    return () => controller.abort();
  }, [loading, project]);

  useLayoutEffect(() => {
    // A new step should start at its summary, never on the confirmation button.
    if (preview || choosing || removing) top.current?.focus();
  }, [preview, choosing, removing]);

  useLayoutEffect(() => {
    if (error) problem.current?.scrollIntoView({ block: "nearest" });
  }, [error]);

  const data = board.roleScopes;
  if (!project) return null;
  if (!data) return <Notice tone="warning">{task ? "Task delegation unavailable" : "Workstream roles unavailable"}</Notice>;
  const current = data.tasks.find((x) => x.task === task);
  const effective = current?.scope ?? scope ?? "";
  const name = (id: string) => (id ? (streams.find((x) => x.project === project && x.id === id)?.name ?? "Unavailable workstream") : "Project");
  const grants = data.grants.filter((g) => g.project === project && g.scope === effective);
  const delegated = data.tasks.filter((x) => x.scope === effective);
  const history = data.ended.filter((d) => d.project === project && d.scope === scope);
  const options = streams.filter((x) => x.project === project && x.state === "active");
  const enabled = board.projects.some((p) => p.project === project && p.mode !== "off");
  const roles = rolesSupported(board) ? rolesFor(board, project) : [];
  const chosenRole = roles.find((r) => r.id === role);
  const candidate = candidates?.find((c) => c.session === session);
  const selected = grants.find((d) => d.id === removing);
  const refused = !enabled
    ? "Enable agents in the project to assign roles."
    : !options.some((s) => s.id === scope)
      ? "Assignment requires an active workstream."
      : !roles.length
        ? "No roles available for this project."
        : "";
  const unavailable =
    refused ||
    (candidates?.length === 0
      ? "No eligible sessions listed for this project."
      : session && candidates && !candidate
        ? "This session is no longer listed for the project."
        : role && !chosenRole
          ? "This role is no longer available for the project."
          : grants.some((d) => d.session === session && d.role === role)
            ? "This session already has this workstream role."
            : "");
  const modal = !!(preview || choosing || removing);
  const assignment = chosenRole && candidate && scope && !unavailable ? { kind: "grant" as const, scope, project, session, role } : undefined;
  const short = shortIds((candidates ?? []).map((c) => c.session));
  const destination = dest ?? effective;
  const validDestination = !destination || options.some((s) => s.id === destination);
  const changed = preview?.request.scope && preview.name !== name(preview.request.scope);
  const invalid = changed || (choosing && !assignment) || (removing && !selected) || (task && !validDestination);

  function close() {
    // A cancelled preview may still answer after the next dialog has opened.
    pending.current = undefined;
    wait(false);
    set(undefined);
    show(false);
    remove(undefined);
    choose("");
    select("");
    list(null);
    loadSessions(false);
    fail("");
  }

  async function run(request?: ScopeRequest) {
    if (busy) return;
    pending.current = request;
    wait(true);
    fail("");
    say("");
    try {
      if (request) {
        const result = await reviewScope(request);
        if (pending.current === request) set(result);
      } else if (preview && !preview.blocked && !invalid) {
        await applyReviewedScope(preview);
        close();
        target(undefined);
        say(
          updated[preview.request.kind] +
            " · " +
            (preview.request.scope ? "Workstream · " + preview.name : "Project · " + project) +
            ". Session and task placement stayed the same.",
        );
      }
    } catch (e) {
      if (pending.current !== request) return;
      // Applying consumes the token even on refusal. Keep the inputs and require a fresh review.
      set(undefined);
      fail(errorText(e));
      if (choosing && !request) {
        list(null);
        loadSessions(true);
      }
    } finally {
      if (pending.current === request) wait(false);
      if (!request) refresh();
    }
  }

  const feedback = (
    <>
      {error && (
        <div ref={problem}>
          <Notice tone="danger">{error}</Notice>
        </div>
      )}
      {notice && <Notice tone="success">{notice}</Notice>}
    </>
  );
  const dialog = (
    <Dialog
      open={modal}
      className="wb-role-dialog"
      returnFocus={heading}
      title={preview ? review[preview.request.kind] : choosing ? "Assign a workstream role" : "Workstream role"}
      onClose={() => {
        if (!busy || !preview) close();
      }}
      footer={
        <>
          <Button disabled={busy && !!preview} onClick={() => (preview && (choosing || removing) ? set(undefined) : close())}>
            {preview && (choosing || removing) ? "Back" : "Cancel"}
          </Button>
          {preview ? (
            !preview.blocked && (
              <Button
                variant={removing || preview.request.kind === "suspend" ? "danger" : "primary"}
                wrap
                subject={preview.token}
                busy={busy}
                disabled={!!invalid}
                onClick={() => void run()}
              >
                {confirm[preview.request.kind]}
              </Button>
            )
          ) : choosing ? (
            <Button
              wrap
              variant="primary"
              subject={JSON.stringify(assignment)}
              disabled={!assignment}
              busy={busy}
              onClick={() => assignment && void run(assignment)}
            >
              Review assignment
            </Button>
          ) : (
            selected &&
            scope && (
              <Button
                wrap
                variant="danger-quiet"
                subject={selected.id}
                busy={busy}
                onClick={() => void run({ kind: "remove", scope, project, designation: selected.id })}
              >
                Remove role
              </Button>
            )
          )}
        </>
      }
    >
      <div ref={top} tabIndex={-1} className="wb-role-meta">
        {(preview ? preview.request.scope : scope) && (
          <div>
            Workstream · <strong>{preview?.name ?? name(effective)}</strong>
          </div>
        )}
        <Disclosure summary={"Project · " + projectName(project)}>
          <CopyField label="Project path" value={project} />
        </Disclosure>
      </div>
      {preview ? (
        <ScopeReview
          preview={preview}
          names={props}
          role={chosenRole?.label}
          candidate={candidate}
          name={name}
          inspect={(id) => {
            close();
            inspect(id);
          }}
        />
      ) : choosing ? (
        <>
          {loading && <Spinner label="Checking project sessions…" />}
          <Select
            name="session"
            label="Session"
            value={candidate?.session ?? ""}
            disabled={!candidates?.length || busy}
            onChange={(e) => {
              choose(e.target.value);
              fail("");
            }}
          >
            <option value="">Choose a session…</option>
            {candidates?.map((c) => (
              <option value={c.session} key={c.session} title={c.session}>
                {props.provider(c.session)} · {sessionTitle(props, c.session, c.title)} · {short(c.session)}
              </option>
            ))}
          </Select>
          {candidate && (
            <Disclosure key={candidate.session} summary="Session identity">
              <Person names={props} session={session} fallback={candidate.title} />
              <CopyField label="Session key" value={session} />
            </Disclosure>
          )}
          <Select
            name="role"
            label="Role"
            value={chosenRole?.id ?? ""}
            disabled={busy || !candidates?.length}
            onChange={(e) => {
              select(e.target.value);
              fail("");
            }}
          >
            <option value="">Choose a role…</option>
            {roles.map((r) => (
              <option value={r.id} key={r.id}>
                {r.label}
              </option>
            ))}
          </Select>
          {!unavailable && chosenRole && <Notice>{chosenRole.summary} Task assignments stay the same. Eligibility is checked on confirmation.</Notice>}
          {!loading && !candidates?.length && (
            <Actions>
              <Button
                wrap
                onClick={() => {
                  fail("");
                  list(null);
                  loadSessions(true);
                }}
              >
                Retry sessions
              </Button>
            </Actions>
          )}
        </>
      ) : (
        selected && <RoleDetails grant={selected} names={props} />
      )}
      {choosing && unavailable && <Notice tone="warning">{unavailable}</Notice>}
      {removing && !selected && <Notice tone="warning">This workstream role is no longer listed.</Notice>}
      {changed ? (
        <Notice tone="warning">The workstream changed. Review the action again.</Notice>
      ) : (
        task && !validDestination && <Notice tone="warning">The destination is no longer active.</Notice>
      )}
      {modal && feedback}
    </Dialog>
  );

  if (task)
    return (
      <>
        <Disclosure
          section
          className="wb-role-delegation"
          summary={"Delegated to " + name(effective) + (current?.suspended ? " · Suspended" : current && !current.verified ? " · Unverified" : "")}
        >
          <span>Only the delegated scope supplies the leader and reviewers. Moving a task or session does not change authority.</span>
          <Select
            label="Delegate task"
            value={destination}
            disabled={busy}
            onChange={(e) => {
              target(e.target.value);
              fail("");
              say("");
            }}
          >
            <option value="">Project</option>
            {options.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
            {!validDestination && (
              <option disabled value={destination}>
                Inactive · {name(destination)}
              </option>
            )}
          </Select>
          <Actions>
            <Button
              wrap
              subject={JSON.stringify([task, project, destination, current?.version])}
              busy={busy && !modal}
              disabled={(!current?.suspended && destination === effective) || !validDestination}
              onClick={() => void run({ kind: "delegate", scope: destination, project, task })}
            >
              Review delegation
            </Button>
          </Actions>
          {!modal && feedback}
        </Disclosure>
        {dialog}
      </>
    );
  if (!scope) return null;
  const canSuspend = grants.length > 0 || delegated.some((d) => !d.suspended);
  return (
    <div className="wb-roles wb-workstream-roles">
      <div className="wb-role-head">
        <h3 ref={heading} tabIndex={-1}>
          Workstream roles
        </h3>
        <Button
          wrap
          variant="quiet"
          icon={<PlusIcon />}
          disabled={!!refused || (busy && !modal)}
          aria-haspopup="dialog"
          onClick={() => {
            say("");
            fail("");
            show(true);
            loadSessions(true);
          }}
        >
          Assign role
        </Button>
      </div>
      {!modal && feedback}
      {refused && <span className="wb-role-meta">{refused}</span>}
      {!grants.length && <span className="wb-role-meta">No roles assigned to this workstream.</span>}
      {grants.map((d) => (
        <RoleRow
          key={d.id}
          names={props}
          grant={d}
          open={() => {
            if (!busy) {
              say("");
              fail("");
              remove(d.id);
            }
          }}
        />
      ))}
      {!!history.length && (
        <Disclosure summary="Recent role changes">
          {history.map((d) => (
            <div key={d.id}>
              {d.label} · {identity(d.session)} · {d.cause} {d.endedAt && new Date(d.endedAt).toLocaleString()}
            </div>
          ))}
        </Disclosure>
      )}
      {(!!delegated.length || canSuspend) && (
        <Disclosure summary={delegated.length ? "Delegated tasks · " + delegated.length : "Scope controls"}>
          <span>Only tasks delegated to this workstream use its leader and reviewers. Moving tasks or sessions does not change authority.</span>
          {!!delegated.length && !grants.some((d) => d.verified && d.actions.some((a) => a.action === "review" && a.usable === true)) && (
            <span>No verified reviewer shown. Eligibility is checked on each review.</span>
          )}
          {delegated.map((d) => (
            <Button key={d.task} wrap variant="quiet" onClick={() => inspect(d.task)}>
              {d.suspended ? "Suspended · " : !d.verified ? "Unverified · " : ""}
              {board.tasks.find((t) => t.id === d.task)?.title ?? d.task}
            </Button>
          ))}
          {canSuspend && (
            <Actions>
              <Button
                wrap
                variant="danger-quiet"
                busy={busy && !modal}
                subject={JSON.stringify([project, scope])}
                onClick={() => void run({ kind: "suspend", scope, project })}
              >
                Suspend scope…
              </Button>
            </Actions>
          )}
        </Disclosure>
      )}
      {dialog}
    </div>
  );
}
