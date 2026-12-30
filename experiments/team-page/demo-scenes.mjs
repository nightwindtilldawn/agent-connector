// What the Team autonomy demo (demo.mjs) shows: a section for each decision, in the order the owner decided them,
// each with a short walkthrough, its scenes and, where a part draws nothing on the page, a small scripted case whose
// answer is shown as text.
//
// A scene is the real page opened on a private engine (test/team-page-world.ts) that `begin` brought to a named state
// with capture.mjs's own steps. Its step buttons make something happen in that engine while the page is open: a
// session's part is played through the agent tools' own handlers, and the owner's part "from another window" through
// the same writes the page makes. No agent runs. `demoSections(null)` answers the same sections for the page written
// as a plain file, where nothing is run.
import { spawn } from "node:child_process";
import { resolve } from "node:path";

const WHO = ["lead", "auth", "mobile", "docs"];

/** What of the two rounds is user-facing and isn't shown live, with why and where it is held instead. */
export const NOT_SHOWN = [
  [
    "Worker delegations taken up again after a restart, and what the leader's worker tool lists (decision 3)",
    "No page changed for it, the scenes' engine has no worker launcher, and its rehearsals live inside test/team-workers.test.ts. The hub runs those tests and says which passed. The worker section of the Team page is as on main and is not pictured again.",
  ],
  [
    "A wait that ends at the CI result of its exact commit (decision 6)",
    "The scenes' engine has no development coordination, so no branch, commit or check is read there. The scene shows the wait itself, which lasts the time the worker gave. The CI part is held by test/team/background.test.ts, which the hub runs, and by test/team-wait-checks.test.ts.",
  ],
  [
    "A session that waits on its tests or a build being offered no further task of the plan until the wait is due (decision 6)",
    "The engine's doing. The next task then reads “It is offered once its session has room for another task”, a sentence the page already had on main. The scene's wait is on a CI check, which holds no further task back. Held by test/team/background.test.ts and test/team-work-2.test.ts.",
  ],
  [
    "A leader starting, resuming and ending a headless session (decision 8)",
    "It is the leader's tool and draws nothing. No real adapter declares headless sessions, and the scenes' engine has none. Held by test/team/headless-review.test.ts, which the hub runs, and by test/team-workers.test.ts. The scene's “resumed” and “replaced” records are written by the scene as the engine writes them.",
  ],
  [
    "An arbiter being asked, and its ruling, as something the page says (decision 4)",
    "The page has no state of its own for either: while an arbiter is asked the row reads as a hold, and after a dismissal the hold is simply gone. The scene shows exactly that, and the step's answer is the engine's. Recorded as an observation in the hand-off of the second round.",
  ],
  [
    "Succession to “a session that knows the run's work” actually naming somebody",
    "The scenes show a listed standby taking over, and a handoff that waits. A familiar session being named is held by test/team/succession.test.ts.",
  ],
  [
    "The coordinator's request to you for more turns, moving turns yourself, pausing a project, the Activity tab",
    "They are on main already (#336). They are in the first scene's page and can be pressed there, and their pictures are under “The same room, places that didn't change”, but no step button drives them.",
  ],
  [
    "The morning report's “Waits for you” line for a task the leader asked to adopt",
    "It is in the page's “Report” section (the last 12 hours, at the end of the right column) once such a task waits: open it in the adoption scene after its steps. The report itself is as on main, and no picture was taken of the line by itself.",
  ],
  [
    "Proactive reassignment on the page (decision 5)",
    "There is none: the behaviour is off in every engine Agent Connector starts and the page's source names nothing of it. The hub shows the engine's refusals as text, and what the rehearsal engine alone records.",
  ],
  [
    "Real agents, real clients, real spending, a real repository or GitHub",
    "By design. Every session here is played through the agent tools' own handlers on a private engine. A run with real agents is a separate decision of yours.",
  ],
  [
    "Narrow, zoomed and short windows, live",
    "A scene's tab can be resized or zoomed by you. The pictures hold each state at 390 × 800 and at 150% and 200% zoom in both themes. The short-window room (--room short) is unchanged by these rounds and is not pictured again.",
  ],
];
const tests = (...refs) => refs.map((ref) => ({ label: ref.endsWith(".png") ? "Screenshot" : "Tests", ref }));

export function demoSections(parts) {
  const step = (name, more = {}) => parts.steps[name](more);
  const world = () => parts.world();

  // ---- how the scenes begin ----
  /** Three workstreams (Checkout, Mobile app, Help pages), each with a leader and a run of its own. "Docs and reviews" leads nothing. */
  const three = async () => {
    const streams = await step("coordinator-begin");
    const keys = await step("autonomy-keys");
    const { runs } = await step("coordinator-runs", { streams });
    return { streams, keys, runs: runs.map((r) => r.id), run: runs[0].id, place: streams[0], players: [...WHO] };
  };
  /** The owner appoints the free session as coordinator and writes an authority with these powers, as the page's two dialogs do. */
  const coordinated = async (s, powers) => {
    const w = world();
    const { designation } = await w.claims.designate(w.project, s.keys.docs, parts.ROLE.directs);
    w.coordination.grant(w.project, {
      designation,
      objective: "Keep the three workstreams moving toward Friday's release.",
      scope: s.streams,
      powers,
      minutes: 480,
      actsMax: 40,
      expected: w.coordination.view(w.project).version,
    });
    w.changed();
    return { ...s, place: null, asks: 0, waiting: [] };
  };
  /** Checkout's run with one planned task, and three tasks under way beside the run that no run has. */
  const besideTheRun = async () => {
    const s = await three();
    const second = await step("session-joins", { player: "second", agent: "claude", title: "Second reviewer", stream: s.streams[0] });
    const work = await step("workstream-work", {
      stream: s.streams[0],
      reviewer: second,
      tasks: [["taxes", "Verify the tax tables", "docs"]],
      outside: [
        ["receipts", "Send a receipt after checkout", "docs"],
        ["coupons", "Apply a coupon code at checkout, also when the basket holds a gift card", "mobile", { by: "second", finding: "A gift card is charged twice." }],
        ["invoice", "Number the invoices", "auth"],
      ],
    });
    return { ...s, second, ...work, asks: 0, players: [...WHO, "second"] };
  };
  /** A run of the whole project whose leader manages review rounds: two tasks, each taken by its worker. */
  const reviewed = async () => {
    const begun = await step("rounds-begin", { rounds: 2 });
    const second = await step("session-joins", { player: "second", agent: "claude", title: "Second reviewer" });
    const arbiter = await step("session-joins", { player: "referee", agent: "claude", title: "Arbiter", role: "arbiter" });
    const keys = await step("autonomy-keys");
    const { task: form } = await step("rounds-task", { key: "form" });
    return { ...begun, second, arbiter, keys, form, place: null, shown: ["form.test.ts"], rounds: 0, players: [...WHO, "second", "referee"] };
  };
  /** Whether the run's first task is held now, and whether an arbiter is asked about it. */
  const held = async () => {
    const { listed } = await step("rounds-task", { key: "form" });
    return listed?.reason === "no-progress" ? (listed.last === "with-arbiter" ? "with-arbiter" : "held") : null;
  };
  const rules = async (s, ruling, more) => {
    if ((await held()) !== "with-arbiter") return { says: "No arbiter is asked about this task. Let the leader ask one first, once the task is held." };
    return { tool: "team_run · arbitrations, then rule", answer: await step("rounds-rule", { by: "referee", ruling, ...more }) };
  };
  /** The terms for a workstream's run to pass to another session at all: said for the role its leader holds now. */
  const handedOn = () => ({ workstreamHandoff: { role: parts.ROLE.lead, endOpen: false } });
  const adopts = async (s, task, title) => {
    const answer = await step("leader-adopts", { by: "auth", run: s.run, designation: s.designation, task, claim: s.claims[task], request: `demo-adopt-${task}-${++s.asks}` });
    const says =
      answer.ok === false
        ? `Refused (${answer.code}). Nothing changed.`
        : answer.outcome === "adopted"
          ? `"${title}" is in the run now, as it is: its claim, holder and proposal are kept, and you confirm its completion.`
          : `"${title}" was not adopted. It stays where it is and waits for you, once.`;
    return { tool: "team_run · adopt", says, answer, look: 'Open "Without asking" in the right column.' };
  };
  const round = async (s, more) => {
    s.rounds++;
    const answer = await step("rounds-round", {
      key: "form",
      worker: "auth",
      claim: s.claims.form,
      by: "docs",
      verdict: "changes-requested",
      finding: { criterion: 0, text: "The form still asks for the name." },
      evidence: tests(...s.shown),
      ...more,
    });
    return { tool: "report_progress, then review_task", answer, look: 'Choose "Tasks and rubrics" and open "Shorten the sign-in form".' };
  };

  // ---- the cases with no page: a rehearsal of their own, in a process of its own (demo-cases.ts) ----
  const answers = new Map();
  let turn = Promise.resolve();
  /** What the rehearsal engine answered for a case, as text. Run once, one at a time, and kept. */
  const rehearsed = (id) => () => {
    if (!answers.has(id)) {
      const run = turn.then(
        () =>
          new Promise((done) => {
            const child = spawn(process.execPath, [resolve(import.meta.dirname, "demo-cases.ts"), id], { cwd: resolve(import.meta.dirname, "../.."), windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
            let out = "";
            let err = "";
            child.stdout.on("data", (d) => (out += d));
            child.stderr.on("data", (d) => (err += d));
            const late = setTimeout(() => child.kill(), 360_000);
            child.on("close", (code) => {
              clearTimeout(late);
              done(code === 0 && out.trim() ? out.trim() : `The case didn't finish (exit ${code}).\n${err.trim().split("\n").slice(-8).join("\n")}`);
            });
          }),
      );
      turn = run.catch(() => {});
      answers.set(id, run);
    }
    return answers.get(id);
  };

  return [
    {
      id: "asking",
      title: "Asking the coordinator",
      source: "ADR 0012, “Asking the coordinator” · docs/team-coordinator.md",
      what: "A workstream's leader can put a request to the project's coordinator in its own words: more turns, a place in the order, a dependency, or a decision. A request changes nothing and wakes nobody. The coordinator reads the open requests when it next acts, does what its authority allows through its own acts, and answers.",
      sees: "In the authority form, one more power: “Be asked by workstream leaders”. In the overview of All workstreams, a section “Asked by leaders” that says how many requests wait, and lists each with the leader's words, how it stands (waiting, answered, taken back, over) and the coordinator's answer.",
      yours: "Appointing a coordinator, writing and withdrawing its authority, and raising any limit. The coordinator can only move turns that are already allowed: the project's total never grows.",
      off: "Off until you tick the power in an authority. Without it a leader's request is refused and nothing is recorded.",
      scenes: [
        {
          id: "asking-power",
          title: "The power, off until you tick it",
          says: "A coordinator is appointed and has an authority with two powers (moving turns, setting the order). Being asked is not one of them.",
          where: "All workstreams. In the right column: “Manage authority”, then “Change what it may decide”.",
          tries: [
            "Press the step: the leader's request is refused, and “Asked by leaders” is nowhere on the page.",
            "In the page, tick “Be asked by workstream leaders” and press “Save authority”.",
            "Press the step again: the request is recorded and the section appears with “1 waiting”.",
          ],
          begin: async () => coordinated(await three(), { turns: true, priority: true }),
          steps: [
            {
              id: "ask",
              label: "Checkout's leader asks the coordinator for turns",
              run: async (s) => {
                const answer = await step("coordinator-asks", { by: "auth", stream: s.streams[0], kind: "turns", words: "Checkout needs six more turns for the tax tables.", request: `demo-ask-${++s.asks}` });
                return {
                  tool: "team_run · ask-coordinator",
                  says: answer.ok === false ? `Refused (${answer.code}): nobody may be asked. Nothing was recorded.` : "Recorded. It waits for the coordinator, and changed no run and no limit.",
                  answer,
                };
              },
            },
            {
              id: "authority",
              label: "What the engine holds of the authority",
              run: async () => {
                const { authority } = await step("coordinator-view");
                return { says: authority ? `Revision ${authority.revision}. Its powers: ${Object.keys(authority.powers).sort().join(", ")}.` : "No authority stands.", answer: authority && { revision: authority.revision, powers: authority.powers, actsMax: authority.actsMax } };
              },
            },
          ],
        },
        {
          id: "asking-requests",
          title: "Leaders ask, the coordinator answers",
          says: "The same project, with the power ticked. Nothing has been asked yet, so the section isn't there.",
          where: "All workstreams. In the right column: “Asked by leaders”, once something was asked.",
          tries: [
            "Take the steps in order and watch the section: “1 waiting”, then “None waiting”.",
            "After the answer, look at the project's turns: two moved from Mobile app to Checkout, and the total is the same.",
            "In the page, “Manage authority”, then “Withdraw”: a request that still waited reads as over.",
          ],
          begin: async () => coordinated(await three(), { turns: true, priority: true, attention: true }),
          steps: [
            {
              id: "ask-turns",
              label: "Checkout's leader asks for six more turns",
              run: async (s) => {
                const answer = await step("coordinator-asks", { by: "auth", stream: s.streams[0], kind: "turns", words: "Checkout needs six more turns: the tax tables for two more countries came in.", request: `demo-ask-${++s.asks}` });
                if (answer.ok !== false) s.waiting.push(answer.asked);
                return { tool: "team_run · ask-coordinator", says: answer.ok === false ? `Refused (${answer.code}).` : "Recorded: it waits for the coordinator. No run, limit or turn changed, and nothing new needs you.", answer };
              },
            },
            {
              id: "answer",
              label: "The coordinator moves 2 unused turns and answers",
              after: "ask-turns",
              run: async (s) => {
                const asked = s.waiting.shift();
                if (!asked) return { says: "No request for turns waits. Let the leader ask first." };
                const answer = await step("coordinator-answers", { streams: s.streams, asked, from: 1, turns: 2, words: "I moved 2 unused turns from Mobile app to Checkout. The other four would have to come from the owner." });
                const { runs, total } = await step("coordinator-runs", { streams: s.streams });
                return { tool: "team_coordinate · move-turns, then answer", says: `Answered. The limits are now ${runs.map((r) => r.turnLimit).join(", ")}: the project's total is still ${total}.`, answer };
              },
            },
            {
              id: "ask-order",
              label: "Mobile app's leader asks for a place in the order",
              run: async (s) => {
                const answer = await step("coordinator-asks", { by: "mobile", stream: s.streams[1], kind: "order", words: "Mobile app should go before Help pages: the release notes quote its screens.", request: `demo-ask-${++s.asks}` });
                if (answer.ok !== false) s.order = answer.asked;
                return { tool: "team_run · ask-coordinator", says: answer.ok === false ? `Refused (${answer.code}).` : "Recorded: it waits for the coordinator.", answer };
              },
            },
            {
              id: "take-back",
              label: "That leader takes its request back",
              after: "ask-order",
              run: async (s) => {
                if (!s.order) return { says: "Nothing of that leader's waits." };
                const answer = await step("coordinator-takes-back", { by: "mobile", stream: s.streams[1], asked: s.order });
                s.order = null;
                return { tool: "team_run · withdraw-request", says: "Taken back by the leader that asked. It no longer waits.", answer };
              },
            },
            {
              id: "ask-decision",
              label: "Help pages' leader asks for a decision",
              run: async (s) => {
                const answer = await step("coordinator-asks", { by: "lead", stream: s.streams[2], kind: "decision", words: "Should the help pages link to the old billing page until the new one ships?", request: `demo-ask-${++s.asks}` });
                return { tool: "team_run · ask-coordinator", says: answer.ok === false ? `Refused (${answer.code}).` : "Recorded: it waits for the coordinator.", answer };
              },
            },
            {
              id: "told",
              label: "What Checkout's leader is told by its own tool",
              run: async (s) => ({ tool: "team_run · status", says: "The leader reads how its requests stand, and the coordinator's answer, in the status it reads anyway.", answer: await step("coordinator-asked", { by: "auth", stream: s.streams[0] }) }),
            },
          ],
        },
      ],
    },
    {
      id: "leading",
      title: "Decisions 2 and 7: who can lead, standby, succession and handing on",
      source: "ADR 0011 decisions 2 and 7 · docs/team-autonomy.md",
      what: "One list of requirements decides whether any agent's session could lead a run now: it is open, has access, is in the right part of the project, has the tools, is identified, is free, and is apart from the work it would have to judge. When a run's leader is gone, leading passes to the standbys you listed, in your order, and then, if you allow it, to a session that already knows the run's work. A workstream's run can also be handed on within its workstream on your word for that run.",
      sees: "In “Without asking”: under each session you tick to stand by, what it lacks and who could lead instead; two new terms (“Then a session that knows the run's work”, “This workstream's run may be handed on”). In the Leader dialog, the same reading under the session you are about to name. When a leader is gone: first a note that it is gone and since when, then, if nobody could be named, a warning that lists each session that was passed over with what it lacks, and what you can do.",
      yours: "Who stands by and in which order, whether succession and handing on are allowed at all, and naming a leader yourself at any time. No session is ever created to lead, and whoever arbitrates a dispute over a run's work never leads it.",
      off: "Both new terms are off until you set them for a run. Reading who can lead refuses nothing.",
      scenes: [
        {
          id: "leading-form",
          title: "The policy form, and who can lead",
          says: "Checkout's run, with nothing allowed yet. The other sessions each lead another workstream, apart from “Docs and reviews”, whose client has reported nothing so far.",
          where: "Checkout. In the right column: “Without asking”, then “Allow for a night”.",
          tries: [
            "Tick a session under “May lead if the leader is gone”: the page says what it lacks, or that it can't tell.",
            "Press the first step, untick and tick “Docs and reviews” again: it is now named as one that could lead.",
            "Tick “Let the leader manage review rounds” and type 9 after “Hold a task after”: the page says the limit and the button can't be pressed.",
            "Allow something, open “Change what is allowed”, press the second step, then save: the engine refuses, because the policy changed elsewhere.",
            "“Change leader” under the leader's name: choose a session and read what it lacks.",
          ],
          begin: three,
          steps: [
            {
              id: "reports",
              label: "The free session's client reports its tools",
              once: true,
              run: async () => {
                await step("autonomy-reports", { by: "docs" });
                return { says: "“Docs and reviews” has called the engine and its client says which tools it has: its identity and tools can be told now." };
              },
            },
            {
              id: "elsewhere",
              label: "Another window of yours changes the policy",
              run: async (s) => {
                const view = await step("autonomy-view", { run: s.run });
                if (!view.stands) return { says: "No policy stands yet. Allow something in the page first." };
                const answer = await step("autonomy-writes", { run: s.run, change: { actsMax: view.policy.actsMax === 30 ? 31 : 30 } });
                return { says: "The policy has a new revision. A form that was opened before this is now out of date.", answer };
              },
            },
            {
              id: "policy",
              label: "What the engine holds of the policy",
              run: async (s) => {
                const view = await step("autonomy-view", { run: s.run });
                return { says: view.stands ? `Revision ${view.policy.revision} stands.` : "Nothing is allowed.", answer: view.stands ? view.policy : null };
              },
            },
          ],
        },
        {
          id: "leading-waits",
          title: "A leader is gone, and nobody can be named",
          says: "Checkout's run with a policy: two sessions stand by, and each of them leads another workstream. A session that knows the run's work may follow them, and there is none.",
          where: "Checkout. In the right column: “Without asking” (press its “Refresh” after a step).",
          tries: [
            "Step 1: a note says the leader is gone and since when. Nobody is named while the time you set runs.",
            "Step 2: the warning lists each session that was passed over on its own line, with what it lacks, then what you can do.",
            "Step 3: the leader is back, keeps its run, and nothing is said any more.",
          ],
          begin: async () => {
            const s = await three();
            await step("policy-writes", { run: s.run, change: { standby: [s.keys.lead, s.keys.mobile], succession: "familiar", ...handedOn() } });
            return s;
          },
          steps: [
            {
              id: "gone",
              label: "The leader's session closes",
              until: "gone",
              run: async (s, r) => {
                r.away.add("auth");
                const answer = await step("autonomy-gone", { by: "auth", run: s.run });
                return { says: "The engine's wake-ups found the leader gone. Nothing is done before the time the policy sets (10 minutes).", answer, look: "Press “Refresh” in “Without asking”." };
              },
            },
            {
              id: "later",
              label: "Move the clock on 11 minutes",
              after: "gone",
              run: async (s) => {
                const answer = await step("autonomy-later", { ms: 11 * 60_000, run: s.run });
                return { says: answer.handoff ? "The time has passed, and nobody could be named. The run waits for you. No session was created." : "The time has passed.", answer, look: "Press “Refresh” in “Without asking”." };
              },
            },
            {
              id: "back",
              label: "The leader comes back",
              after: "gone",
              run: async (s, r) => {
                r.away.delete("auth");
                r.done.splice(0);
                const answer = await step("autonomy-back", { by: "auth", run: s.run });
                return { says: "The leader is open again and keeps its run.", answer, look: "Press “Refresh” in “Without asking”." };
              },
            },
          ],
        },
        {
          id: "leading-passes",
          title: "A leader is gone, and a standby takes over",
          says: "Checkout's run with a policy: “Docs and reviews” stands by. It leads nothing else, and its client has reported its tools.",
          where: "Checkout. The leader's name in the right column, and “Without asking”.",
          tries: [
            "Step 1, then step 2: the standby leads the run now. “Without asking” lists the step with its fixed reason and the policy's revision.",
            "The run, its turn limit and its tasks are as they were.",
          ],
          begin: async () => {
            const s = await three();
            await step("autonomy-reports", { by: "docs" });
            await step("policy-writes", { run: s.run, change: { standby: [s.keys.docs], ...handedOn() } });
            return s;
          },
          steps: [
            {
              id: "gone",
              label: "The leader's session closes",
              once: true,
              run: async (s, r) => {
                r.away.add("auth");
                const answer = await step("autonomy-gone", { by: "auth", run: s.run });
                return { says: "The leader is gone. Nothing is done before the time the policy sets (10 minutes).", answer };
              },
            },
            {
              id: "later",
              label: "Move the clock on 11 minutes",
              after: "gone",
              once: true,
              run: async (s) => {
                const answer = await step("autonomy-later", { ms: 11 * 60_000, run: s.run });
                const { runs } = await step("coordinator-runs", { streams: s.streams });
                return { says: runs[0].leader === s.keys.docs ? "The engine named the standby as leader, by the same path your own button uses, and recorded it." : "Nobody was named.", answer, look: "Press “Refresh” in “Without asking”." };
              },
            },
          ],
        },
      ],
    },
    {
      id: "workers",
      title: "Decision 3: worker delegation and recovery through a restart",
      source: "ADR 0011 decision 3 · docs/team-workers.md",
      what: "A worker delegation is your approval, for one run, of the choices a leader may start workers from (which client, in which folder, with which model and settings, under which billing). After a restart of Agent Connector a delegation that still stands is taken up again, once each of its choices was compared with what you reviewed. A choice that differs is retired and needs you again. Nothing is revived, reset or launched again, and going back to a checkpoint ends every delegation while keeping every request and start, so the same request starts nothing twice.",
      sees: "Nothing new on the page: the worker section of the Team page is as it is on main. What changed is what the engine does at a restart, and what the leader's own tool answers: which approved choices can start now and why not, and the run's worker counts against the delegation's limits.",
      yours: "Giving, limiting and ending a delegation, and accepting for one run a choice whose model is confirmed only after a first turn. A refused choice takes nothing from either limit.",
      off: "Off without a delegation. Not qualified against real clients: tested with stand-ins only.",
      nopage: "This part has no page of its own in these two rounds, and the synthetic engine behind the scenes has no worker launcher. There is no scripted answer to show either: its rehearsals live inside their test file, with stand-in adapters. The button below runs those tests now and says which passed. That shows the behaviour is held on this head. It is not an answer of the tool.",
      cases: [{ id: "workers-restart", kind: "held", title: "The tests that hold it, run now", run: parts && rehearsed("workers-restart") }],
    },
    {
      id: "rounds",
      title: "Decision 4: review rounds, progress, the hold, the arbiter and the ruling",
      source: "ADR 0011 decision 4 · docs/team-review-rounds.md",
      what: "With “review rounds” in a run's policy, two change requests in a row no longer wait for you by themselves. The engine measures each round from the task's own records: a finding the reviewer closed, a criterion newly shown met with evidence, or new evidence for an open finding. After the number of rounds you set (2 to 5) in a row without any of that, the task is held. The leader may then ask an arbiter, a session that had no part in the task and leads nothing in the run. The arbiter upholds or dismisses each blocking finding, with evidence for a dismissal.",
      sees: "In the policy form: “Let the leader manage review rounds” and “Hold a task after … rounds”. In a task's row under “Tasks and rubrics”: its rounds, oldest first, once there are two; the badge “Held for its leader” or “Held for an arbiter”, with who was asked to rule and until when; and under “Needs you” only what has become yours.",
      yours: "The number of rounds, and every task that is held if no arbiter is asked. A ruling approves nothing, completes nothing and changes no acceptance criterion: completion is still confirmed as before.",
      off: "Off until a run's policy says it. Without it the earlier rule stands: two change requests in a row wait for you.",
      scenes: [
        {
          id: "rounds",
          title: "Rounds with and without progress, a hold, an arbiter",
          says: "A run of the whole project whose policy holds a task after 2 rounds in a row without progress. “Shorten the sign-in form” is taken by its worker and has no round yet.",
          where: "All workstreams (this project has one run, so the page's heading is “Team chat”) → “Tasks and rubrics” → open “Shorten the sign-in form”.",
          tries: [
            "One round: nothing is listed, since there is nothing to compare it with.",
            "A round with something new, then two with nothing new: the task is held, and “Needs you” says why.",
            "While the task is held, “The reviewer approves” is refused: no review is taken until the hold has ended.",
            "Ask the arbiter, then let it dismiss the finding: the hold is gone, nothing is approved, and no round was added.",
            "Let the reviewer approve: “Approved · same reviewer session”.",
            "An arbiter rules once on a claim. To see it uphold the finding instead, press “Start over” and go the same way to “The arbiter upholds the finding”: the verdict stands, and the worker is asked for the change.",
          ],
          begin: reviewed,
          steps: [
            {
              id: "new",
              label: "A round with something new",
              run: async (s) => {
                s.shown.push(`form-${s.shown.length}.png`);
                const answer = await round(s, { says: "I added a screenshot of the form.", summary: "Not yet: the name is still asked for." });
                return { ...answer, says: `Round ${s.rounds}: the worker showed new evidence, and the reviewer asked for changes again.` };
              },
            },
            {
              id: "same",
              label: "A round with nothing new",
              run: async (s) => {
                const answer = await round(s, { says: "The name field is gone, as I said.", summary: "Nothing new was shown." });
                return { ...answer, says: `Round ${s.rounds}: the same evidence, the same finding. ${answer.answer.listed?.reason === "no-progress" ? "The task is held." : "Not held yet."}` };
              },
            },
            {
              id: "arbitrate",
              label: "The leader asks the arbiter",
              run: async (s) => {
                const stands = await held();
                if (stands !== "held") return { says: stands ? "An arbiter is already asked about this task." : "The task isn't held: there is nothing to rule on yet. Two rounds in a row with nothing new hold it." };
                return { tool: "team_run · rounds, then arbitrate", says: "The arbiter is asked to rule on the hold. The hold stands meanwhile.", answer: await step("rounds-arbitrate", { leader: s.leader, arbiter: s.arbiter, reason: "The reviewer and the worker read the first criterion differently." }) };
              },
            },
            {
              id: "dismiss",
              label: "The arbiter dismisses the finding",
              run: async (s) => ({
                says: "Dismissed, with evidence. The hold is gone. Nothing is approved and no round is added.",
                ...(await rules(s, "dismissed", { evidence: `${s.shown.at(-1)} shows two fields, and neither is the name.`, summary: "The screenshot is of the sign-in form, and the name field is gone." })),
              }),
            },
            {
              id: "uphold",
              label: "The arbiter upholds the finding",
              run: async (s) => ({ says: "Upheld: the reviewer's verdict stands, the hold is over, and the worker is asked for the change. Nothing is approved.", ...(await rules(s, "upheld", { summary: "The form still shows a name field on a narrow screen." })) }),
            },
            {
              id: "approve",
              label: "The reviewer approves",
              run: async (s) => {
                const answer = await round(s, { verdict: "approved", finding: undefined, says: "Nothing changed since the last round.", summary: "Both criteria hold." });
                return { ...answer, says: `Round ${s.rounds}: approved. You confirm the task's completion as before.` };
              },
            },
            { id: "task", label: "How the engine shows the task", run: async () => ({ says: "What the page reads for the task's row.", answer: await step("rounds-task", { key: "form" }) }) },
          ],
        },
      ],
    },
    {
      id: "waits",
      title: "Decision 6: background waits on CI",
      source: "ADR 0011 decision 6 · docs/team-recovery.md",
      what: "A worker that started something that finishes by itself (tests, a build, a CI check) reports that it waits, with the minutes it should take, and ends its turn. It is asked for nothing and is not counted as stalled until then. New in these rounds: a wait on a CI check records the one branch the worker registered for the task and its exact commit, and development coordination's monitor makes the wait due as soon as that commit's checks have ended. Anything that can't be tied to the wait that exactly leaves it at the time the worker gave.",
      sees: "Under a waiting task's name, in “Who has what” and in its row: what its holder started, until about when it waits, and the holder's own line about it. The page had no words for this before the demo (it said “once something this page has no words for has happened”, on main too): corrected on the demo branch, see “Defects found and corrected”. The CI part changes when the wait ends, not what is drawn.",
      yours: "Whether findings may wake sessions at all (“Wake sessions for this” in development coordination) and whether GitHub may be read. A result is evidence and completes nothing.",
      off: "Needs development coordination in Coordinate mode with waking allowed and a source for the checks. Without them the wait simply lasts the time the worker gave, at most four hours.",
      nopage: "The CI result itself can't be shown in a scene: the synthetic engine behind the scenes has no development coordination, so no branch or check is read there. There is no scripted answer to show either: its rehearsals live inside their test file, with a repository in a temporary folder and a GitHub in memory. The button below runs those tests now and says which passed. That shows the behaviour is held on this head. It is not an answer of the tool.",
      scenes: [
        {
          id: "waits",
          title: "A worker waits in the background",
          says: "A run of the whole project. “Shorten the sign-in form” is taken by its worker, which has reported nothing yet.",
          where: "All workstreams (this project has one run, so the page's heading is “Team chat”). Under the conversation: “Who has what”. Or “Tasks and rubrics” → “Shorten the sign-in form”.",
          tries: [
            "Step 1: under the task's name the page says what its holder started, until about when it waits, and the holder's own line about it.",
            "Step 2: the holder's own list of tasks says the same, with whether the wait is due.",
            "Step 3: the next report ends the wait, and the line is gone.",
          ],
          begin: reviewed,
          steps: [
            {
              id: "waits",
              label: "The worker reports that it waits 30 minutes on a CI check",
              run: async (s) => ({
                tool: "report_progress · waitingOn",
                says: "The wait is recorded. Here no branch is registered, so nothing ties it to a commit: it lasts the 30 minutes the worker gave.",
                answer: await world().call("auth", "report_progress", { claim: s.claims.form, progress: "in_progress", waitingOn: { kind: "ci", minutes: 30, note: "The checks of the pull request." } }),
              }),
            },
            {
              id: "listed",
              label: "What the worker's own list of tasks says",
              run: async (s) => {
                const { tasks } = await world().call("auth", "list_tasks");
                const mine = tasks.find((t) => t.id === s.form);
                const waitingOn = mine?.waitingOn ?? mine?.claim?.waitingOn ?? null;
                return { tool: "list_tasks", says: waitingOn ? "The task says what it waits on and until when." : "The task waits on nothing.", answer: mine && { id: mine.id, title: mine.title, waitingOn } };
              },
            },
            {
              id: "reports",
              label: "The worker reports again",
              after: "waits",
              run: async (s) => ({ tool: "report_progress", says: "Any other report ends the wait.", answer: await world().call("auth", "report_progress", { claim: s.claims.form, progress: "in_progress", note: "The checks passed. Going on." }) }),
            },
          ],
        },
      ],
      cases: [{ id: "waits-ci", kind: "held", title: "The tests that hold the CI part, run now", run: parts && rehearsed("waits-ci") }],
    },
    {
      id: "adoption",
      title: "Decision 11 (later part): discovery and adoption by a run's leader",
      source: "ADR 0011 decision 11 · docs/team-adoption.md",
      what: "A run's leader can read the work under way in the part of the project it leads that isn't its run's: tasks with their holder, claim, proposal and review, and the sessions working there. Where your policy for the run says so, it can bring one such task into the run as it is. The task keeps its claim, holder, proposal and reviews, and the run's limits are untouched. A disputed task is not adopted: one held by a session the run doesn't name, sent back by its review, held or under arbitration, or belonging to another run or part.",
      sees: "In the policy form: “Let the leader adopt work that is already under way”, and a sentence for it under what the policy allows. In “Without asking”: “Adopted by the leader” with each task, who adopted it, when and under which revision; and a warning, “Work the leader asked to adopt waits for you”, with each task and why.",
      yours: "Whether a leader may adopt at all, every disputed task, and confirming the completion of each adopted task.",
      off: "Off until a policy for the run says it. Without the term every request to adopt is refused.",
      scenes: [
        {
          id: "adoption",
          title: "A task adopted, and tasks left for you",
          says: "Checkout's run has one planned task. Beside the run, in the same workstream, three tasks are under way that no run has. Nothing is allowed yet.",
          where: "Checkout. In the right column: “Without asking”.",
          tries: [
            "Press “The leader asks to adopt the receipts task” now: refused, the term is off.",
            "In the page: “Allow for a night”, tick “Let the leader adopt work that is already under way”, “Allow”. Or press “You allow adoption from another window”.",
            "Ask again: the receipts task is adopted. The coupons and invoice tasks are left for you, each with why.",
            "“Eleven more tasks”: the list says how many it leaves out.",
          ],
          begin: besideTheRun,
          steps: [
            {
              id: "discover",
              label: "The leader reads the work under way",
              run: async (s) => ({ tool: "team_run · discover", says: "A read: it changes nothing.", answer: await world().call("auth", "team_run", { action: "discover", run: s.run, designation: s.designation }) }),
            },
            {
              id: "allow",
              label: "You allow adoption from another window",
              run: async (s) => {
                const answer = await step("policy-writes", { run: s.run, change: { adoption: true, workers: [s.keys.docs, s.second] } });
                return { says: answer.refused ? `Refused (${answer.refused}): ${answer.says}` : "The run's policy says the term now, and names two sessions as workers.", answer, look: "Press “Refresh” in “Without asking”." };
              },
            },
            { id: "receipts", label: "The leader asks to adopt the receipts task", run: (s) => adopts(s, "receipts", "Send a receipt after checkout") },
            { id: "coupons", label: "…the coupons task, which its review sent back", run: (s) => adopts(s, "coupons", "Apply a coupon code at checkout, also when the basket holds a gift card") },
            { id: "invoice", label: "…the invoice task, which it holds itself", run: (s) => adopts(s, "invoice", "Number the invoices") },
            {
              id: "many",
              label: "Eleven more tasks, and the leader asks for each",
              once: true,
              run: async (s) => {
                const more = Array.from({ length: 11 }, (_, i) => [`stock-${i + 1}`, `Count the stock of warehouse ${i + 1}`, "mobile"]);
                const { claims } = await step("workstream-work", { stream: s.streams[0], outside: more, claimsEach: 20 });
                const left = [];
                for (const [task] of more) left.push((await step("leader-adopts", { by: "auth", run: s.run, designation: s.designation, task, claim: claims[task], request: `demo-more-${task}` })).outcome === "adopted" ? "adopted" : "left for you");
                return { tool: "team_run · adopt, eleven times", says: "Each is held by a session the run doesn't name, so each is left for you.", answer: left };
              },
            },
          ],
        },
      ],
    },
    {
      id: "headless",
      title: "Decision 8 (later part): headless sessions, and the same reviewer session across rounds",
      source: "ADR 0011 decision 8 · docs/team-headless-sessions.md · docs/team-review-continuity.md",
      what: "A run's leader can ask for a headless session (one a command runs by itself, with no window), take it up again and end it, each through the worker delegation you gave for the task. And where a task's delegation allows it, the engine takes a named reviewer's headless session up again for the next review round, once for a round, so the reviewer that asked for changes is the one that reads the answer. It records whether the reviewer was resumed or replaced, and why.",
      sees: "In a task's row, once there are two rounds: for each round whether its reviewer was the same session, the same one resumed, or a replacement, with the engine's reason for a replacement.",
      yours: "The worker delegation for the task, and naming another reviewer when a session can't be taken up again.",
      off: "Off without your worker delegation for the task. No adapter of a real client declares headless sessions yet, so nothing starts one.",
      nopage: "Starting, resuming and ending a headless session has no page: it is the leader's tool. The scene's records of “resumed” and “replaced” are written by the scene as the engine writes them, because no agent of the synthetic engine has headless sessions. There is no scripted answer to show for the leader's tool: its rehearsals live inside their test file, with a test agent whose client runs sessions with nobody at them. The button below runs those tests now and says which passed. That shows the behaviour is held on this head. It is not an answer of the tool.",
      scenes: [
        {
          id: "headless-reviewer",
          title: "The same reviewer, resumed, then replaced",
          says: "A run of the whole project. “Fix the reset email bug” is taken by its worker and has no round yet.",
          where: "All workstreams (this project has one run, so the page's heading is “Team chat”) → “Tasks and rubrics” → open “Fix the reset email bug”.",
          tries: [
            "Step 1, then step 2: “Round 2 · … same reviewer session, resumed”, with the green dot.",
            "Step 3: “Round 3 · … Approved · reviewer replaced”, the amber dot, and why the earlier session wasn't resumed.",
          ],
          begin: reviewed,
          steps: [
            {
              id: "first",
              label: "Round 1: the reviewer asks for changes",
              once: true,
              run: async (s) => ({
                tool: "report_progress, then review_task",
                says: "One round: nothing is listed yet.",
                answer: await step("rounds-round", { key: "reset", worker: "mobile", claim: s.claims.reset, by: "docs", verdict: "changes-requested", says: "Reset links hold in every time zone.", evidence: tests("reset.test.ts"), summary: "One test is missing.", finding: { criterion: 1, text: "Nothing tests an expired link." } }),
              }),
            },
            {
              id: "resumed",
              label: "Round 2: its session is taken up again",
              after: "first",
              once: true,
              run: async (s) => ({
                says: "The engine's record says the reviewer's session was resumed for this round.",
                answer: await step("rounds-round", {
                  key: "reset",
                  worker: "mobile",
                  claim: s.claims.reset,
                  by: "docs",
                  verdict: "changes-requested",
                  says: "Added the test for an expired link.",
                  evidence: tests("reset.test.ts", "expired.test.ts"),
                  summary: "The test is there. It uses one time zone.",
                  finding: { criterion: 1, text: "The expired-link test uses one time zone." },
                  noted: { session: s.keys.docs, outcome: "resumed" },
                }),
              }),
            },
            {
              id: "replaced",
              label: "Round 3: it can't be resumed, and you name another reviewer",
              after: "resumed",
              once: true,
              run: async (s) => {
                await step("rounds-reviewer", { key: "reset", reviewer: s.second });
                return {
                  says: "The earlier session's client no longer had that conversation. The record says so, and the round is the new reviewer's.",
                  answer: await step("rounds-round", {
                    key: "reset",
                    worker: "mobile",
                    claim: s.claims.reset,
                    by: "second",
                    verdict: "approved",
                    says: "The test covers both sides of the date line.",
                    evidence: tests("reset.test.ts", "expired.test.ts", "date-line.test.ts"),
                    summary: "Both criteria hold.",
                    noted: { session: s.keys.docs, outcome: "not-resumed", reason: "gone" },
                  }),
                };
              },
            },
          ],
        },
      ],
      cases: [{ id: "headless-start", kind: "held", title: "The tests that hold the leader's headless sessions, run now", run: parts && rehearsed("headless-start") }],
    },
    {
      id: "overnight",
      title: "Overnight readiness: “Before you leave”",
      source: "docs/team-overnight.md",
      what: "A check you can read before leaving a run by itself. It says whether the run would go on until its policy ends and what would stop it first, in the order it would stop it, and it says what it couldn't determine as exactly that. It reads only: it grants, starts and wakes nothing and costs no turn.",
      sees: "A section “Before you leave” under “Without asking”, with its state in its heading: “Stops now”, “Not all known” or nothing in the way. What stops the run now is in view without opening anything. Opened: “Check again”, the state with its time, and two lists, “Would stop it if it happens” and “Looked at”.",
      yours: "Everything it names. It changes nothing, allows nothing and promises nothing: every step is still decided when it is taken.",
      off: "Always there for a run that hasn't ended. With no policy it simply says that the run stops now.",
      scenes: [
        {
          id: "overnight",
          title: "Each answer of the check",
          says: "Checkout's run with a plan of three tasks and no policy. The check says “Stops now”.",
          where: "Checkout. In the right column: “Before you leave”. Press “Check again” after a step.",
          tries: [
            "As it opens: “Stops now”, with the line that stops it in view.",
            "Step 1, then “Check again”: nothing stops it now; what comes at a known time stays in view; open the two lists.",
            "Step 2, then “Check again”: “Not all known”. A session nothing can be told of is never listed as fine.",
            "Step 4, then “Check again”: several things stop it at once, each on a line.",
            "Or write the policy yourself in “Without asking” and check again.",
          ],
          begin: async () => {
            const s = await three();
            const second = await step("session-joins", { player: "second", agent: "claude", title: "Second reviewer", stream: s.streams[0] });
            const work = await step("workstream-work", {
              stream: s.streams[0],
              reviewer: second,
              tasks: [
                ["taxes", "Verify the tax tables", "docs"],
                ["rates", "Compare the tax rates of every country with last year's tables and list each rate that changed", "docs", { dependencies: ["taxes"] }],
                ["notes", "Write the release notes", "docs", { dependencies: ["rates"] }],
              ],
            });
            return { ...s, second, ...work, players: [...WHO, "second"] };
          },
          steps: [
            {
              id: "policy",
              label: "You write a policy from another window",
              run: async (s) => {
                await step("autonomy-reports", { by: "docs" });
                await step("overnight-change", { run: s.run, develops: { mode: "observe", wake: false, github: false } });
                const answer = await step("policy-writes", { run: s.run, change: { workers: [s.second], standby: [s.keys.docs], succession: "familiar", reviewRounds: 2, endGoneClaims: true } });
                return { says: "A policy stands for eight hours: a worker, a standby leader, succession, review rounds, and ending the claims of sessions that are gone.", answer, look: "Press “Check again” in “Before you leave”." };
              },
            },
            {
              id: "untold",
              label: "Nothing can be told of the standby session",
              run: async (s) => {
                await step("overnight-change", { run: s.run, untold: ["docs"] });
                return { says: "Nothing says now whether “Docs and reviews” is there.", look: "Press “Check again”." };
              },
            },
            {
              id: "told",
              label: "It can be told again",
              after: "untold",
              run: async (s) => {
                await step("overnight-change", { run: s.run, told: ["docs"] });
                return { says: "“Docs and reviews” can be told of again.", look: "Press “Check again”." };
              },
            },
            {
              id: "trouble",
              label: "The run is paused, two sessions close, a task is edited",
              once: true,
              run: async (s, r) => {
                r.away.add("auth").add("second");
                await step("overnight-change", { run: s.run, pause: true, close: ["auth", "second"] });
                await step("task-edited", { run: s.run, key: "rates", title: "Compare the tax rates of every country with last year's tables and name each rate that changed" });
                return { says: "Paused elsewhere; the leader and the reviewer closed; a task you approved was changed and waits for you.", look: "Press “Check again”." };
              },
            },
            {
              id: "mended",
              label: "The run goes on and the sessions are back",
              after: "trouble",
              once: true,
              run: async (s, r) => {
                r.away.clear();
                await step("overnight-change", { run: s.run, resume: true, open: ["auth", "second"] });
                return { says: "Resumed, and both sessions are open. The edited task still waits for you: decide it on the task's card.", look: "Press “Check again”." };
              },
            },
            { id: "engine", label: "What the engine itself answers", run: async (s) => ({ tool: "GET /api/v1/working-state/overnight", says: "The answer the page reads.", answer: await step("overnight-check", { run: s.run }) }) },
          ],
        },
      ],
    },
    {
      id: "reassignment",
      title: "Decision 5 (later part): proactive reassignment, built and off",
      source: "ADR 0011 decision 5 · docs/team-reassignment.md",
      what: "A run's leader could hand a task held by a worker that is there to another session of your list, as one engine act with a visible handoff. (The part already in use is different: the engine names another worker when the named one is gone.)",
      sees: "Nothing. The Team page offers no such term, and nothing in the page's source names it.",
      yours: "Turning it on at all. You decided that it stays off until its fault injection, randomized sequences, real file writes and the evaluation of the decision itself have been independently reviewed. None of that review has happened yet.",
      off: "Off, and not by a setting: no engine that Agent Connector starts accepts the term or the act. Both are refused with not-qualified, whatever a policy or a ledger says. Turning it on later is a change to the source with its own review.",
      nopage: "There is no page for this part. The first case is the engine as Agent Connector starts it. The second is the rehearsal engine that is told the behaviour is qualified, which no engine of yours is: it is here so that you can see what a handoff would record.",
      cases: [
        { id: "reassignment-off", title: "As any engine you start answers: refused", run: parts && rehearsed("reassignment-off") },
        { id: "reassignment-on", title: "On the rehearsal engine only: what a handoff records", run: parts && rehearsed("reassignment-on") },
      ],
    },
  ];
}
