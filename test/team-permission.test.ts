// Who may write to whom, asked again after the look at a recipient's folder (docs/adr/0007-team-coordination-loop.md,
// "A look before a handoff is a wait"; docs/team.md, "Pausing"). In a project with Team on the engine looks at a
// session's folder before it hands anything over to it, which takes time. Whatever changes meanwhile, the message that
// waited must be answered as the same message sent right after is. The table holds that for each kind of sender. The
// engine is the one src/compose.ts composes, and the look is its own.
import "./team/homes.ts";
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import type { AgentSessionPrincipal } from "../src/messaging/principal.ts";
import type { SendResult } from "../src/messaging/messenger.ts";
import { TEAM_REFUSALS } from "../src/team-runs.ts";
import { engine, LEAD, OTHER, type Setup, TEAM_LEADER, WORKER, WORKER2 } from "./team-engine.ts";

const UNREACHABLE = /^That session isn't one this session can reach\.$/;
const UNCHECKED = /^That session couldn't be checked now\. Try again shortly\.$/;
const REVOKED = /revoked/;
/** What a message is answered with: it goes, the owner is asked first, or it is refused in these words. */
type Answer = "goes" | "asks" | RegExp;

interface Case {
  s: Setup;
  /** The recipient, in the project of the stage, where Team is on and a run is open. */
  to: string;
  /** The project the sending session (OTHER) is in, which may write to the recipient's. */
  own: string;
  /** Unrelated projects: nobody may write there, or OTHER's project may (`allowed`). With an open run, or without one. */
  plain: string;
  run: string;
  allowedPlain: string;
  allowedRun: string;
  /** Another project whose sessions may write to the recipient's, and a folder in no project. */
  writer: string;
  nowhere: string;
}

/** The table: what changes during the look, and what a session's, the owner's and the engine's own message comes to. */
const CHANGES: Record<string, { change: (c: Case) => unknown; session: Answer; owner: Answer; engine: "goes" | "stays"; asksReply?: true }> = {
  nothing: { change: () => {}, session: "goes", owner: "goes", engine: "goes" },
  "the recipient moves within its project": { change: ({ s, to }) => s.opens(to, join(s.folder, "sub")), session: "goes", owner: "goes", engine: "goes" },
  "the recipient moves to another project": { change: ({ s, to, plain }) => s.opens(to, plain), session: UNREACHABLE, owner: "goes", engine: "stays" },
  "the recipient moves to another project with a run": { change: ({ s, to, run }) => s.opens(to, run), session: UNREACHABLE, owner: "goes", engine: "stays" },
  "the recipient moves to a project the sender may write to": {
    change: ({ s, to, allowedPlain }) => s.opens(to, allowedPlain),
    session: "goes",
    owner: "goes",
    engine: "stays",
  },
  "the recipient moves to a project the sender may write to, with a run": {
    change: ({ s, to, allowedRun }) => s.opens(to, allowedRun),
    session: "goes",
    owner: "goes",
    engine: "stays",
  },
  "the recipient moves to the sender's own project": { change: ({ s, to, own }) => s.opens(to, own), session: "goes", owner: "goes", engine: "stays" },
  "the recipient leaves every project": { change: ({ s, to, nowhere }) => s.opens(to, nowhere), session: UNREACHABLE, owner: "goes", engine: "stays" },
  "the recipient's folder is known no more": { change: ({ s, to }) => s.unplaces(to), session: UNREACHABLE, owner: "goes", engine: "stays" },
  "the sender moves to another project": { change: ({ s, plain }) => s.opens(OTHER, plain), session: UNREACHABLE, owner: "goes", engine: "goes" },
  "the sender moves to another project that may write there": {
    change: ({ s, writer }) => s.opens(OTHER, writer),
    session: "goes",
    owner: "goes",
    engine: "goes",
  },
  "the sender moves to the recipient's project": { change: ({ s }) => s.opens(OTHER, s.folder), session: "goes", owner: "goes", engine: "goes" },
  "the sender leaves every project": { change: ({ s, nowhere }) => s.opens(OTHER, nowhere), session: /isn't in a project/, owner: "goes", engine: "goes" },
  "the pair's approval is taken back": { change: ({ s, to }) => s.projects.revokePair(OTHER, to), session: "asks", owner: "goes", engine: "goes" },
  "the recipient's access is revoked": { change: ({ s, to }) => revoke(s, to), session: UNREACHABLE, owner: UNREACHABLE, engine: "stays" },
  "the sender's access is revoked": { change: ({ s }) => revoke(s, OTHER), session: REVOKED, owner: "goes", engine: "goes" },
  "the agent's access is revoked": {
    change: ({ s }) => s.access.revoke({ kind: "integration", integration: "test" }),
    session: REVOKED,
    owner: UNREACHABLE,
    engine: "stays",
  },
  "the recipient turns out to work for another session": {
    change: ({ s, to }) => subordinate(s, to),
    session: UNREACHABLE,
    owner: UNREACHABLE,
    engine: "stays",
  },
  "the sender turns out to work for another session": {
    change: ({ s }) => subordinate(s, OTHER),
    session: /subordinate agent/,
    owner: "goes",
    engine: "goes",
  },
  "whether the recipient works for another session can't be told any more": {
    change({ s, to }) {
      const told = s.integrations.participation.bind(s.integrations);
      s.integrations.participation = (agent, id) => (`${agent}:${id}` === to ? { ok: false, unavailable: true, reason: "Its log is gone." } : told(agent, id));
    },
    session: UNCHECKED,
    owner: UNCHECKED,
    engine: "stays",
  },
  "agent messaging is switched off": {
    change: ({ s }) => s.messaging.policy.update({ enabled: false }),
    session: /turned off/,
    owner: "goes",
    engine: "stays",
  },
  "the project's rule is taken back": {
    change: ({ s, own }) => assert.ok(s.projects.removeDirection(own, s.project)),
    session: UNREACHABLE,
    owner: "goes",
    engine: "goes",
  },
  "the project's rule lets no answer back any more, and one is asked for": {
    change: ({ s, own }) => s.projects.allow(own, s.project, false),
    session: /couldn't be delivered back/,
    owner: "goes",
    engine: "goes",
    asksReply: true,
  },
  "Team is switched off": { change: ({ s }) => s.workClaims.setSettings(s.project, { team: "off" }), session: "goes", owner: "goes", engine: "stays" },
  "everything is paused": {
    change: ({ s }) => s.teamRuns.pauseAll(),
    session: new RegExp(`^${TEAM_REFUSALS.pausedAll.slice(0, 20)}`),
    owner: "goes",
    engine: "stays",
  },
};

const idOf = (session: string) => session.slice("test:".length);
const subordinate = (s: Setup, session: string) => s.db.prepare("UPDATE sessions SET parent = 'test:another' WHERE key = ?").run(session);
const revoke = (s: Setup, session: string) => s.access.revoke({ kind: "session", agent: "test", sessionId: idOf(session) });

/** The stage with its other projects, a run in the recipient's project, and OTHER in its own, in a pair the owner approved. */
async function stage(to: string): Promise<Case> {
  const s = await engine();
  assert.equal(s.messaging.policy.update({ firstContactApproval: true }).ok, true);
  const place = (name: string) => join(s.folder, "..", name);
  const project = (name: string) => {
    s.opens(OTHER, place(name));
    const registered = s.projects.register(place(name));
    assert.ok(registered.ok);
    return registered.root;
  };
  const [plain, run, allowedPlain, allowedRun, writer, own] = ["plain", "run", "allowed", "allowed-run", "writer", "own"].map(project) as [
    string,
    string,
    string,
    string,
    string,
    string,
  ];
  for (const at of [run, allowedRun]) {
    s.workClaims.setSettings(at, { mode: "ask", team: "ask" });
    await s.moves(WORKER2, at);
    s.teamRuns.start(at, { goal: "Another.", leader: (await s.workClaims.designate(at, WORKER2, TEAM_LEADER)).designation });
  }
  for (const [a, b] of [
    [own, s.project],
    [writer, s.project],
    [own, allowedPlain],
    [own, allowedRun],
  ])
    s.projects.allow(a!, b!);
  s.projects.approvePair(OTHER, to);
  s.start();
  return { s, to, own, plain, run, allowedPlain, allowedRun, writer, nowhere: place("nowhere") };
}

/** From now on `change` happens once: when the engine has looked at the recipient's folder, before it goes on. Says whether it has. */
function duringLook({ s, to }: Pick<Case, "s" | "to">, change: () => unknown) {
  const look = s.integrations.beforeHandoff!;
  let changed = false;
  s.integrations.beforeHandoff = (agent, session) => {
    const made = look(agent, session);
    if (`${agent}:${session}` !== to || changed) return made;
    return made?.then(async (seen) => {
      assert.deepEqual(seen, [true], "the engine's own look was made");
      assert.equal(sentTo(s, to), 0);
      changed = true;
      await change();
      return seen;
    });
  };
  return () => changed;
}
const sentTo = (s: Setup, session: string) => s.dispatched.filter((d) => d.to === session).length;

let keys = 0;
/** A session's message, from the folder it is in now, or the owner's. */
function send(s: Setup, from: string | "owner", to: string, requireReply = false): Promise<SendResult> {
  const session = s.integrations.get("test")!.sessions!;
  const principal: AgentSessionPrincipal | null = from === "owner" ? null : { ...s.principal(from), workspace: session.folderNow!(idOf(from)) ?? null };
  return s.messenger.send({
    from: principal ?? { kind: "user" },
    presenter: from === "owner" ? "user" : from,
    idempotencyKey: `p${++keys}`,
    to: { agent: "test", sessionId: idOf(to) },
    text: "Go on.",
    requireReply,
  });
}

const answered = (r: SendResult): string => (r.state === "queued" ? "goes" : r.state === "held" ? "asks" : r.reason!);
const matches = (r: SendResult, expected: Answer, label: string) =>
  typeof expected === "string" ? assert.equal(answered(r), expected, label) : assert.match(answered(r), expected, label);
const turnOf = (s: Setup, message: string) =>
  s.db.prepare("SELECT r.project, t.state FROM team_turns t JOIN team_runs r ON r.id = t.run WHERE t.message = ?").all(message);

for (const from of ["session", "owner"] as const)
  test(`the ${from}'s message that waited for the look at its recipient's folder is answered as the same one sent right after, whatever changed meanwhile`, async () => {
    for (const [what, row] of Object.entries(CHANGES)) {
      const c = await stage(WORKER);
      const { s, to } = c;
      try {
        const changed = duringLook(c, () => row.change(c));
        const sender = from === "session" ? OTHER : "owner";
        const waited = await send(s, sender, to, row.asksReply);
        assert.ok(changed(), what);
        const sent = sentTo(s, to);
        const fresh = await send(s, sender, to, row.asksReply);
        matches(fresh, row[from], `${what}: sent after it`);
        // One that would ask the owner first can't any more: it was accepted, so it is refused, saying that.
        if (row[from] === "asks") assert.match(waited.reason!, /needs approval/, what);
        else assert.equal(answered(waited), answered(fresh), what);
        if (row[from] === "goes") {
          assert.equal(sent, 1, what);
          continue;
        }
        assert.deepEqual([waited.state, sent], ["failed", 0], what);
        // Its turn of the run comes back. The owner's message had none.
        const [turn, ...more] = turnOf(s, waited.id!) as Array<{ state: string }>;
        assert.deepEqual([turn?.state, more], [from === "session" ? "returned" : undefined, []], what);
      } finally {
        await s.close();
      }
    }
  });

test("a message whose recipient moved during the look to a project its sender may write to counts in the run there, as one sent right after does", async () => {
  const c = await stage(WORKER);
  const { s, to } = c;
  try {
    duringLook(c, () => s.opens(to, c.allowedRun));
    const [waited, fresh] = [await send(s, OTHER, to), await send(s, OTHER, to)];
    const used = (r: SendResult) =>
      (turnOf(s, r.id!) as Array<{ project: string; state: string }>).filter((t) => t.project === c.allowedRun).map((t) => t.state);
    assert.deepEqual([used(waited), used(fresh)], [["used"], ["used"]]);
  } finally {
    await s.close();
  }
});

test("a wake-up that waited for the look at its recipient's folder goes only where a new one would, whatever changed meanwhile", async () => {
  for (const [what, row] of Object.entries(CHANGES)) {
    const c = await stage(LEAD);
    const { s, to } = c;
    try {
      const changed = duringLook(c, () => row.change(c));
      await s.tick();
      assert.ok(changed(), what);
      assert.equal(sentTo(s, to), row.engine === "goes" ? 1 : 0, what);
      if (row.engine === "goes") continue;
      assert.deepEqual(
        s.db
          .prepare("SELECT t.state FROM team_turns t JOIN team_wakes w ON w.message = t.message WHERE w.recipient = ?")
          .all(to)
          .map((t) => t.state),
        ["returned"],
        what,
      );
      // And no new one goes, for as long as that stands.
      for (let i = 0; i < 5; i++) await s.tick();
      assert.equal(sentTo(s, to), 0, what);
    } finally {
      await s.close();
    }
  }
});

test("a message a project's consent let through is asked for that same consent after the look", async () => {
  const takeBack = ({ s }: Case) => {
    for (const { revision } of s.projects.consents.list()) assert.ok(s.projects.consents.remove(revision));
  };
  const give = ({ s }: Case) => assert.ok(s.projects.consents.add(s.projects.consents.preview(s.folder)!.confirmation));
  const rows: Record<string, [change: (c: Case) => unknown, waited: Answer, fresh: Answer]> = {
    nothing: [() => {}, "goes", "goes"],
    "the recipient moves within the project": [({ s, to }) => s.opens(to, join(s.folder, "sub")), "goes", "goes"],
    "the recipient moves to another project": [({ s, to, plain }) => s.opens(to, plain), UNREACHABLE, UNREACHABLE],
    // It has ended, or its client doesn't say: what waited keeps the folder it was allowed from. A new one names its own.
    "where the sender is can't be told any more": [
      ({ s }) => {
        const sessions = s.integrations.get("test")!.sessions!;
        const told = sessions.folderNow!;
        sessions.folderNow = (id) => (id === idOf(OTHER) ? undefined : told(id));
      },
      "goes",
      /isn't in a project/,
    ],
    "the consent is taken back": [takeBack, /consent could not be verified/, "asks"],
    // The one the owner gave since is for new messages. A message that waited never goes by it, as a waiting reply doesn't.
    "the consent is taken back and given anew": [(c) => [takeBack(c), give(c)], /consent could not be verified/, "goes"],
  };
  for (const [what, [change, waited, fresh]] of Object.entries(rows)) {
    const c = await stage(WORKER);
    try {
      c.s.projects.revokePair(OTHER, c.to);
      c.s.db.prepare("DELETE FROM agent_pair_manual").run();
      c.s.opens(OTHER, c.s.folder);
      give(c);
      const changed = duringLook(c, () => change(c));
      matches(await send(c.s, OTHER, c.to), waited, what);
      assert.ok(changed(), what);
      matches(await send(c.s, OTHER, c.to), fresh, `${what}: sent after it`);
    } finally {
      await c.s.close();
    }
  }
});

test("where no look is made, a message that waits for something else goes as before Team, wherever its recipient is by then", async () => {
  const c = await stage(WORKER);
  const { s, to } = c;
  try {
    s.workClaims.setSettings(s.project, { team: "off" });
    assert.equal(s.integrations.beforeHandoff!("test", idOf(to)), undefined);
    s.during.proof = () => {
      s.during.proof = undefined;
      s.opens(to, c.plain);
    };
    // Sent right after it, it is refused. That is how messaging was before Team, and Team changes nothing where it is off.
    assert.deepEqual([answered(await send(s, OTHER, to)), sentTo(s, to)], ["goes", 1]);
    assert.match(answered(await send(s, OTHER, to)), UNREACHABLE);
  } finally {
    await s.close();
  }
});
