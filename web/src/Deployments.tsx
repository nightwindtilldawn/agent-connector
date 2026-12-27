// Which versions of Agent Connector ran here, who put them there and on whose word, and what going back would do
// (docs/development-coordination.md). A plan is worked out here and changes nothing. What carries one out is a command the
// owner starts themselves, because it stops the engine this page comes from.
import { useEffect, useState } from "react";
import type { Deployment, DeploymentsView, PlanView } from "../../src/deployment/types.ts";
import { api, timeAgo } from "./api.ts";
import { type Acting, Outcome } from "./Development.tsx";
import { deployedBy, deploymentSays, downtime, lossLines, type NameOf, planSays, short, upgradeLines } from "./development-view.ts";
import {
  Actions,
  Badge,
  Button,
  Card,
  CardHelp,
  CardSection,
  CopyField,
  Disclosure,
  EmptyState,
  Notice,
  StatusItem,
  StatusList,
  TextField,
} from "./ui/index.ts";
import { watchQuery } from "./watchQuery.ts";

const at = (ms: number) => new Date(ms).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });

export function Deployments({ changes, nameOf, busy, said, act }: { changes: EventTarget; nameOf: NameOf } & Acting) {
  const [view, show] = useState<(DeploymentsView & { canChange: boolean }) | null>(null);
  const [failed, fail] = useState(false);
  const [to, setTo] = useState("");
  const [plan, setPlan] = useState<PlanView | null>(null);
  useEffect(
    () =>
      watchQuery(
        changes,
        (signal) => api.deployments(signal),
        (now) => {
          show(now);
          fail(false);
        },
        () => fail(true),
      ),
    [changes],
  );
  if (!view) return failed ? <Notice tone="danger">The deployment history couldn’t be read.</Notice> : <p role="status">Reading the history…</p>;
  const prepare = (key: string, ask: Parameters<typeof api.planDeployment>[0]) => {
    setPlan(null);
    return act(key, async () => setPlan(await api.planDeployment(ask)));
  };
  return (
    <>
      {view.trouble && (
        <Notice tone="warning" title="This isn’t being recorded">
          {view.trouble}
        </Notice>
      )}
      {view.now && (
        <StatusList wrap>
          <StatusItem
            tone="success"
            label="Running now"
            value={short(view.now.version.commit)}
            note={`Since ${at(view.now.since)}, ledger schema ${view.now.version.schema ?? "unknown"}${view.now.changed ? ". Its folder has changes that aren’t committed" : ""}.`}
          />
        </StatusList>
      )}
      {plan && <PlanCard plan={plan} close={() => setPlan(null)} />}
      {view.canChange && (
        <form
          className="ui-form-row"
          onSubmit={(e) => {
            e.preventDefault();
            if (to.trim()) void prepare("plan", { to: to.trim() });
          }}
        >
          <TextField
            label="Plan a deployment"
            className="dev-command"
            value={to}
            placeholder="A commit or a branch, such as origin/main"
            onChange={(e) => setTo(e.target.value)}
          />
          <Button type="submit" busy={busy === "plan"} disabled={!to.trim() || busy !== null}>
            Work out a plan
          </Button>
        </form>
      )}
      <Outcome of="plan" said={said} />
      <section aria-label="Deployment history">
        <h3>History</h3>
        {view.deployments.length === 0 ? (
          <EmptyState>Nothing is on record yet.</EmptyState>
        ) : (
          <div className="ui-stack">
            {view.deployments.map((d) => (
              <Entry
                key={d.id}
                d={d}
                view={view}
                nameOf={nameOf}
                busy={busy}
                said={said}
                act={act}
                plan={(data) => void prepare(`back:${d.id}`, { back: d.id, data })}
              />
            ))}
          </div>
        )}
      </section>
    </>
  );
}

function Entry({
  d,
  view,
  nameOf,
  busy,
  said,
  act,
  plan,
}: { d: Deployment; view: DeploymentsView & { canChange: boolean }; nameOf: NameOf; plan: (data: boolean) => void } & Acting) {
  const { title, label, tone } = deploymentSays(d);
  const taken = view.checkpoints.find((c) => c.id === d.checkpoint);
  const down = downtime(d);
  const checks = [...d.checksBefore.map((c) => ({ ...c, when: "before" })), ...d.checksAfter.map((c) => ({ ...c, when: "after" }))];
  const wrong = checks.filter((c) => !c.ok);
  const latest = view.deployments.find((x) => x.kind !== "first" && x.state !== "undone")?.id === d.id;
  return (
    <Card title={title} status={<Badge tone={tone}>{label}</Badge>}>
      <CardHelp>
        {at(d.startedAt)} · {deployedBy(d, nameOf)}
        {down && ` · ${d.kind === "outside" ? "not running" : "down"} for ${down}`}
      </CardHelp>
      {d.detail && d.state !== "done" && (
        <Notice tone={d.state === "running" ? "warning" : "neutral"} live={false}>
          {d.detail}
        </Notice>
      )}
      {wrong.map((c) => (
        <Notice key={c.when + c.name} tone="danger" live={false} title={c.name}>
          {c.detail}
        </Notice>
      ))}
      <Outcome of={`back:${d.id}`} said={said} />
      {d.kind === "deployment" && latest && (d.state === "done" || d.state === "failed") && view.canChange && (
        <Actions>
          <Button size="sm" busy={busy === `back:${d.id}`} disabled={busy !== null && busy !== `back:${d.id}`} subject={d.id} onClick={() => plan(false)}>
            See what going back would do
          </Button>
        </Actions>
      )}
      {d.kind === "outside" && d.authorization.kind === "unknown" && view.canChange && <State d={d} busy={busy} said={said} act={act} />}
      <Disclosure summary="Details">
        <StatusList wrap>
          <StatusItem
            tone="neutral"
            label="Version"
            value={`${short(d.from.commit)} to ${short(d.to.commit)}`}
            note={`Tree ${short(d.from.tree)} to ${short(d.to.tree)}`}
          />
          <StatusItem tone="neutral" label="Ledger schema" value={`${d.from.schema ?? "unknown"} to ${d.to.schema ?? "unknown"}`} />
          {taken ? (
            <StatusItem
              tone={taken.problem ? "danger" : "success"}
              label="Checkpoint"
              value={taken.problem ? "Can’t be used" : taken.verifiedAt ? `Verified ${timeAgo(taken.verifiedAt)}` : "Not verified"}
              note={taken.problem ?? `${taken.files} files, ${Math.max(1, Math.round(taken.bytes / 1e6)).toLocaleString()} MB, in ${taken.folder}`}
            />
          ) : (
            <StatusItem tone="off" label="Checkpoint" value={d.kind === "deployment" || d.kind === "restoration" ? "None" : "None on record"} />
          )}
          {checks.map((c) => (
            <StatusItem
              key={c.when + c.name}
              tone={c.ok ? "success" : "danger"}
              label={c.name}
              value={`${c.ok ? "Passed" : "Failed"} ${c.when}`}
              note={c.detail}
            />
          ))}
        </StatusList>
        <Pulls title="Pull requests" pulls={d.pulls} />
      </Disclosure>
    </Card>
  );
}

function Pulls({ title, pulls }: { title: string; pulls: Deployment["pulls"] }) {
  if (!pulls.length) return null;
  return (
    <Disclosure summary={title} meta={String(pulls.length)}>
      <ul className="dev-paths">
        {pulls.map((p) => (
          <li key={p.commit}>
            {p.number !== null && <code>#{p.number}</code>} <span>{p.title}</span>
          </li>
        ))}
      </ul>
    </Disclosure>
  );
}

/** What the owner says afterwards of a version nobody recorded. It is kept as their statement. */
function State({ d, busy, said, act }: { d: Deployment } & Acting) {
  const [words, setWords] = useState("");
  const key = `state:${d.id}`;
  return (
    <Disclosure summary="Say what this was">
      <form
        className="ui-stack"
        onSubmit={(e) => {
          e.preventDefault();
          if (words.trim()) void act(key, () => api.stateDeployment(d.id, "owner", words.trim()));
        }}
      >
        <TextField
          label="In your own words"
          value={words}
          maxLength={500}
          help="Kept as your statement. It doesn’t become an approval."
          onChange={(e) => setWords(e.target.value)}
        />
        <Outcome of={key} said={said} />
        <Actions>
          <Button type="submit" size="sm" busy={busy === key} disabled={!words.trim()}>
            Record it as mine
          </Button>
        </Actions>
      </form>
    </Disclosure>
  );
}

/** What a plan does, as the engine worked it out. The approval shows the same. */
export function PlanDetails({ plan }: { plan: PlanView }) {
  const { kind, body } = plan;
  const lost = lossLines(body.lost);
  const gone = lost.filter((l) => !l.again);
  const rewritten = upgradeLines(body.upgrade);
  return (
    <div className="ui-stack">
      {body.blockers.map((b) => (
        <Notice key={b} tone="danger" live={false} title="This stands in the way">
          {b}
        </Notice>
      ))}
      <ul className="dev-paths">
        {planSays(kind, body).map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
      {gone.length > 0 && (
        <Notice tone="warning" live={false} title={`This would be lost${body.checkpoint ? `, made since ${at(body.checkpoint.at)}` : ""}`}>
          <ul className="dev-paths">
            {gone.map((l) => (
              <li key={l.what}>
                <b>{l.what}:</b> {l.says}
              </li>
            ))}
          </ul>
        </Notice>
      )}
      {rewritten.length > 0 && (
        <Notice tone="warning" live={false} title="Its upgrade changes records in the ledger">
          <ul className="dev-paths">
            {rewritten.map((u) => (
              <li key={u.what}>
                <b>{u.what}:</b> {u.says}
              </li>
            ))}
          </ul>
        </Notice>
      )}
      {lost.length > gone.length && (
        <p className="ui-group-help">
          Read again by itself afterwards:{" "}
          {lost
            .filter((l) => l.again)
            .map((l) => `${l.what} (${l.says})`)
            .join("; ")}
          .
        </p>
      )}
      {body.warnings.map((w) => (
        <Notice key={w} tone="warning" live={false}>
          {w}
        </Notice>
      ))}
      <StatusList wrap>
        {body.checks.map((c) => (
          <StatusItem key={c.name} tone={c.ok ? "success" : "danger"} label={c.name} value={c.ok ? "Passed" : "Failed"} note={c.detail} />
        ))}
      </StatusList>
      <Pulls title={kind === "deployment" ? "Pull requests that come in" : "Pull requests in the version it goes to"} pulls={body.pulls} />
      <Pulls title="Pull requests that go out" pulls={body.without} />
    </div>
  );
}

function PlanCard({ plan, close }: { plan: PlanView; close: () => void }) {
  const blocked = plan.body.blockers.length > 0;
  return (
    <Card title={plan.kind === "deployment" ? "What this deployment would do" : "What going back would do"} status={<Badge>Nothing changed yet</Badge>}>
      <PlanDetails plan={plan} />
      <CardSection>
        {!blocked && (
          <>
            <p className="ui-group-help">Run this in a terminal. It then asks for your approval of this exact plan in the desktop app.</p>
            <CopyField label="Command" value={plan.command} />
          </>
        )}
        <Actions>
          <Button size="sm" onClick={close}>
            Close
          </Button>
        </Actions>
      </CardSection>
    </Card>
  );
}
