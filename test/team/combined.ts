// npm run team:rehearsal [-- --shots <folder>]
//
// The combined rehearsal of Team and session organization (docs/team.md, docs/session-organization.md): the owner's
// eight points, one after the other, as one afternoon in one project. The engine is the real one, on a ledger in a
// temporary folder that is removed at the end. The page is the built one, in a hidden window, and the owner's part is
// pressed in it. The agents are test agents (test/team/agents.ts): they act only through their own tools, no provider
// is asked anything, and what they say is written here. So this shows what Agent Connector does with agents' words,
// not how well a model finds them.
//
// Each point ends at its first check that doesn't hold, says which, and the others go on. Any that failed makes the
// command fail. It needs the page (npm run build:web) and takes under a minute when all of them hold.
import "./homes.ts";
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import type { AutomaticPlaces, Organization } from "../../src/api-types.ts";
import type { Script } from "./agents.ts";
import { Harness, pageBuilt, NO_PAGE, ROUTED, STEADY } from "./harness.ts";
import { leader, reviewer, worker } from "./scripts.ts";
import { TEAM_LEADER, teamPlan } from "./team.ts";

const POINTS = [
  "Automatic session organization",
  "Independent sessions outside Team runs",
  "Unified conversation",
  "Direct leader messaging",
  "Switching leaders",
  "Workstream creation and filtering",
  "Progress and approval updates",
  "Manual placement corrections and undo",
] as const;

const at = process.argv.indexOf("--shots");
const shots = at > 0 ? resolve(process.argv[at + 1] ?? "shots") : null;
const webDir = resolve(import.meta.dirname, "..", "..", "dist", "web");
if (!pageBuilt(webDir)) {
  console.error(NO_PAGE);
  process.exit(2);
}
if (shots) mkdirSync(shots, { recursive: true });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const say = (line: string) => process.stdout.write(`${line}\n`);

// ---- the window ----

interface Sent {
  method: string;
  path: string;
  body: string;
}

class Page {
  private readonly child: ChildProcess;
  private readonly waiting = new Map<number, { done: (answer: any) => void; fail: (error: Error) => void }>();
  private asked = 0;
  private gone = false;
  private constructor(child: ChildProcess) {
    this.child = child;
  }

  static async open(electron: string, profile: string): Promise<Page> {
    const child = spawn(electron, [join(import.meta.dirname, "combined-window.cjs")], {
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      windowsHide: true,
      env: { ...process.env, REHEARSAL_PROFILE: profile },
    });
    const page = new Page(child);
    await new Promise<void>((ready, fail) => {
      child.on("error", fail);
      child.on("close", (code) => {
        page.gone = true;
        const error = new Error(`The rehearsal's window is gone (${code}).`);
        fail(error);
        for (const w of page.waiting.values()) w.fail(error);
      });
      child.on("message", (m: any) => {
        if (m.ready) return ready();
        const w = page.waiting.get(m.id);
        page.waiting.delete(m.id);
        if (m.error) w?.fail(new Error(m.error));
        else w?.done(m.answer);
      });
    });
    return page;
  }

  private ask(act: string, what: object = {}): Promise<any> {
    if (this.gone) return Promise.reject(new Error("The rehearsal's window is gone."));
    return new Promise((done, fail) => {
      this.waiting.set(++this.asked, { done, fail });
      this.child.send({ id: this.asked, act, ...what });
    });
  }

  async close() {
    if (this.gone) return;
    const closed = new Promise((r) => this.child.once("close", r));
    this.child.kill();
    await closed;
  }

  load = (url: string) => this.ask("load", { url });
  run = (code: string) => this.ask("run", { code });
  sent = (): Promise<Sent[]> => this.ask("sent");
  errors = (): Promise<string[]> => this.ask("errors");
  hold = (part: string) => this.ask("hold", { part });
  held = (): Promise<number> => this.ask("held");
  release = () => this.ask("release");
  cut = (part: string | null) => this.ask("cut", { part });

  size = (width: number, height: number) => this.ask("size", { width, height });
  async shot(name: string) {
    await sleep(150);
    if (shots) await this.ask("shot", { file: join(shots, `${name}.png`) });
  }

  /** Waits until this is so in the page. What the page shows instead is in the error. */
  async until(code: string, what: string, seconds = 20) {
    for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(100)) if (await this.run(`Boolean(${code})`)) return;
    throw new Error(
      `${what}: not so after ${seconds} seconds. The page shows: ${(await this.run("document.body.innerText")).replace(/\s+/g, " ").slice(0, 1500)}`,
    );
  }

  async press(code: string, what: string) {
    await this.until(`${code} && !${code}.disabled && ${code}.getAttribute("aria-disabled") !== "true"`, `${what} can be pressed`);
    await this.run(`${code}.click(); void 0`);
  }

  /** As a person's input reaches React: the field's own setter, then the event. */
  /** Space goes down on it, or comes up again. It presses at the release, as a browser does it. */
  async space(code: string, way: "down" | "up") {
    const key = (type: string) => `el.dispatchEvent(new KeyboardEvent(${q(type)}, { key: " ", code: "Space", bubbles: true, cancelable: true }))`;
    await this.run(`(() => { const el = ${code}; ${way === "down" ? `el.focus(); ${key("keydown")}` : `if (${key("keyup")}) el.click()`}; })()`);
  }

  async type(code: string, text: string, what: string) {
    await this.until(code, what);
    await this.run(`(() => { const el = ${code}; const of = { TEXTAREA: HTMLTextAreaElement, SELECT: HTMLSelectElement }[el.tagName] ?? HTMLInputElement;
      Object.getOwnPropertyDescriptor(of.prototype, "value").set.call(el, ${JSON.stringify(text)});
      el.dispatchEvent(new Event(el.tagName === "SELECT" ? "change" : "input", { bubbles: true })); })()`);
  }

  text = (inside: string): Promise<string> => this.run(`document.querySelector(${JSON.stringify(inside)})?.innerText ?? ""`);
}

const q = JSON.stringify;
const button = (text: string, inside = "") =>
  `[...document.querySelectorAll(${q(`${inside} button`)})].filter((b) => b.textContent.trim() === ${q(text)}).at(-1)`;
const labelled = (label: string, inside = "") => `document.querySelector(${q(`${inside} [aria-label="${label}"]`)})`;
const field = (label: string, inside: string) =>
  `(() => { const l = [...document.querySelectorAll(${q(`${inside} label`)})].find((x) => x.textContent.trim() === ${q(label)}); return l && document.getElementById(l.htmlFor); })()`;
const has = (text: string, inside: string) => `document.querySelector(${q(inside)})?.innerText.includes(${q(text)})`;
/** A row of Team's left column: the one called exactly this, else the first that says it. */
const row = (text: string) =>
  `(() => { const rows = [...document.querySelectorAll(".team-rail .ui-list-row-main")]; return rows.find((b) => b.querySelector(".ui-list-row-label")?.textContent.trim() === ${q(text)}) ?? rows.find((b) => b.innerText.includes(${q(text)})); })()`;
/** The action beside a session's row that opens its own, complete conversation in the Workbench. */
const transcript = (title: string) => `${row(title)}.closest(".ui-list-row").querySelector('[aria-label^="Open the conversation of"]')`;
const item = (text: string) => `[...document.querySelectorAll("[role=menu] [role^=menuitem]")].find((b) => b.textContent.includes(${q(text)}))`;
/** One session among those the open "Change recipient" dialog offers. */
const picked = (text: string) => `[...document.querySelectorAll("dialog[open] .team-pick .ui-list-row-main")].find((b) => b.textContent.includes(${q(text)}))`;
const leaderButton = `document.querySelector(".team-leader-menu")`;
const composer = `document.querySelector(".team-compose textarea")`;
const enter = `${composer}.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); void 0`;
const sendButton = button("Send", ".team-compose");
const canSend = `${sendButton}?.getAttribute("aria-disabled") !== "true" && ${sendButton}?.getAttribute("aria-busy") !== "true"`;
const mine = (text: string) => `[...document.querySelectorAll(".team-line--owner")].find((l) => l.querySelector(".team-bubble")?.textContent === ${q(text)})`;
const chip = (text: string) => `[...document.querySelectorAll('[aria-label="What to show"] [role=radio]')].find((b) => b.textContent === ${q(text)})`;
/** One line of the conversation that has all of these. */
const line = (...texts: string[]) => `[...document.querySelectorAll(".team-talk > li")].find((l) => ${q(texts)}.every((t) => l.innerText.includes(t)))`;
/** A session's row under a workstream, or in the general group, in the Workbench's list. */
const inList = (title: string, group: string) =>
  `[...document.querySelectorAll(".rail .streamNav")].some((g) => g.innerText.trim().startsWith(${q(group)}) && g.innerText.includes(${q(title)}))`;
const topBar = (name: string) => `document.querySelector('.topbar [aria-label="${name}"]')`;

// ---- what the sessions do ----

/** Scripts of one session, one after the other in each of its turns. */
const all =
  (...scripts: Script[]): Script =>
  async (turn) => {
    for (const script of scripts) await script(turn);
  };

/**
 * What the tools' guidance asks of any session: where sessions are organized, one line on what it is for, and its
 * workstream. It looks at those there are first, and names a new one only when none `fits`. Shown one of that name
 * all the same, it joins that.
 */
const purposeOf =
  (purpose: string, name: string, fits?: RegExp): Script =>
  async (turn) => {
    if ((await turn.call("list_tasks")).result?.sessionOrganization !== "on") return;
    const tell = async (workstream?: object) => (await turn.call("organize_sessions", { sessions: [{ purpose, workstream }] })).result;
    const there = fits && (await tell())?.workstreams?.find((w: any) => fits.test(w.name));
    const [first] = (await tell(there ? { existing: there.id } : { create: { name, purpose } }))?.results ?? [];
    if (first?.outcome === "choose" && first.related?.[0]?.id) await tell({ existing: first.related[0].id });
  };

/** What it asks of the session that leads: a word on each session that has none, by what team_overview shows of it. */
const sorts =
  (known: Array<[about: RegExp, workstream: string, purpose: string]>): Script =>
  async (turn) => {
    if ((await turn.call("list_tasks")).result?.sessionOrganization !== "on") return;
    const { sessions = [], workstreams = [] } = (await turn.call("team_overview")).result ?? {};
    const words = sessions.flatMap((s: any) => {
      const found = s.needsWord && known.find(([about]) => about.test(`${s.name ?? ""} ${s.purpose ?? ""}`));
      if (!found) return [];
      const there = workstreams.find((w: any) => w.name === found[1]);
      return [{ session: s.session, purpose: found[2], workstream: there ? { existing: there.id } : { create: { name: found[1], purpose: found[2] } } }];
    });
    if (words.length) await turn.call("organize_sessions", { sessions: words });
  };

/** Told by the owner to put a session somewhere, the one that leads asks for exactly that, whatever it was told of it. */
const insists: Script = async (turn) => {
  for (const { text } of turn.arrivals) {
    const [, about, name] = /^Put “(.+)” in (.+)\.$/.exec(text) ?? [];
    if (!about) continue;
    const { sessions, workstreams } = (await turn.call("team_overview")).result;
    const session = sessions.find((s: any) => `${s.name ?? ""} ${s.purpose ?? ""}`.includes(about))?.session;
    // An empty workstream that organization made is archived with the last place in it: then it asks for it anew.
    const there = workstreams.find((w: any) => w.name === name);
    const workstream = there ? { existing: there.id } : { create: { name, purpose: about } };
    const { ok, results } = (await turn.call("organize_sessions", { sessions: [{ session, workstream }] })).result;
    insisted.push({ ok, session, name, outcome: results?.[0]?.outcome });
  }
};
const insisted: Array<{ ok?: boolean; session?: string; name: string; outcome?: string }> = [];

/** The last thing it says in a turn the owner wrote to. */
const answers =
  (name: string): Script =>
  async (turn) => {
    for (const a of turn.arrivals) if (a.via === "owner") turn.say(`${name} here. You wrote: ${a.text}`);
  };

const GOAL = "Take card payments in every country.";
const id = (n: number) => `00000000-0000-4000-8000-0000000000${String(n).padStart(2, "0")}`;

// ---- the rehearsal ----

const results: Array<{ point: string; failed: string | null }> = [];
/** `when`: more of a point that was tried before, where it takes something that comes later. The point fails with it. */
async function point(name: (typeof POINTS)[number], run: () => Promise<string>, when = "") {
  if (!results.some((r) => r.point === name)) results.push({ point: name, failed: null });
  const at = results.findIndex((r) => r.point === name);
  try {
    say(`${at + 1}. ${name}${when}: ${await run()}`);
  } catch (error) {
    const failed = error instanceof Error ? error.message : String(error);
    results[at].failed ??= failed;
    say(`${at + 1}. ${name}${when}: FAILED. ${failed}`);
  }
}

const electron = process.env.TEAM_REHEARSAL_ELECTRON ?? ((await import("electron")) as unknown as { default: string }).default;
const log = console.log;
console.log = () => {};
const h = await Harness.open({ start: Date.now(), webDir });
// The computer's own time from here: the page has no other.
await h.stop();
h.releaseClock();
await h.start();
const { owner, agents } = h;
let page: Page | null = null;
let stop = () => {};
try {
  const project = await owner.registerProject();
  // Seconds stand for the hours agents take, so the limit on task writes in a minute is the highest there is.
  await owner.settings(project, { mode: "ask", acceptance: "owner-after-review", team: "ask", limits: { writesPerMinute: 600 } });
  await owner.messagingPolicy({ enabled: true });
  const open = (agent: string, n: number, title: string, script: Script) => agents.open(agent, id(n), { workspace: h.project, title, script });
  const named = { worker: `${ROUTED.id}:${id(3)}`, reviewer: `${STEADY.id}:${id(4)}` };
  const plan = (goal: string) => ({ ...teamPlan(goal, named), workstream: { create: { name: "Checkout", purpose: goal } } });
  const known: Parameters<typeof sorts>[0] = [
    [/search index/i, "Search", "Make search fast"],
    [/manual|docs|questions/i, "Documentation", "The user documentation"],
  ];
  const lead = open(STEADY.id, 1, "Lead the shop", all(leader({ plan }), sorts(known), insists, answers("The first leader")));
  const second = open(STEADY.id, 2, "Plan the release", all(leader({ plan }), sorts(known), answers("The second leader")));
  open(ROUTED.id, 3, "Build the checkout", worker({ sloppyFirst: ["b"] }));
  open(STEADY.id, 4, "Review the shop", reviewer());
  const manual = open(STEADY.id, 5, "Write the user manual", purposeOf("Write the user manual", "Documentation"));
  const faq = open(ROUTED.id, 6, "Answer common questions", purposeOf("Answer common questions in the documentation", "Docs", /documentation/i));
  // It works on a task of its own, in no run. The last one never calls a tool of Agent Connector's.
  const solo = open(
    ROUTED.id,
    7,
    "Move the help pages",
    all(purposeOf("Move the help pages into the documentation", "Documentation"), worker({ claimsReady: true })),
  );
  const quiet = open(STEADY.id, 8, "Rebuild the search index", async () => {});
  await h.tick();
  stop = h.serve();

  const organization = (): Promise<Organization> => owner.read(`/api/v1/working-state/organization?project=${encodeURIComponent(project)}`);
  const placeOf = async (session: string) => {
    const org = await organization();
    const place = org.sessions.find((s) => s.session === session)?.place;
    return place ? { in: org.workstreams.find((w) => w.id === place.workstream)?.name ?? null, by: place.by, id: place.id } : null;
  };
  const eventually = async (what: string, so: () => Promise<boolean>, seconds = 20) => {
    for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(150)) if (await so()) return;
    throw new Error(`${what}: not so after ${seconds} seconds.`);
  };
  const posts = async (part: string) => (await p.sent()).filter((s) => s.method === "POST" && s.path.includes(part));

  const p = (page = await Page.open(electron, join(h.root, "window")));
  const { body: pair } = await h.workbench("POST", "/api/v1/workbench/pair-codes");
  await p.load(`${h.url}/?pair=${pair.code}&view=workspace`);
  await p.until(topBar("Team"), "Team is in the top bar");
  const team = async () => {
    if (await p.run(`Boolean(document.querySelector(".team[data-state]"))`)) return;
    await p.press(topBar("Team"), "Team");
    await p.until(`document.querySelector(".team[data-state]")`, "the Team room is open");
  };
  /** A session's row under a workstream's heading, or under none, in Team's left column. */
  const inTeam = (title: string, group: string) =>
    p.until(
      `[...document.querySelectorAll(".team-rail-group")].some((g) => (g.querySelector("h3") ?? g.querySelector(".team-rail-stream .ui-list-row-label"))?.textContent.trim() === ${q(group)} && g.textContent.includes(${q(title)}))`,
      `${title} is under ${group} in Team`,
    );
  /** The same in the Workbench's own list, opened on the way. */
  const inWorkbench = async (title: string, group: string) => {
    if (!(await p.run(`Boolean(document.querySelector(".rail"))`))) await p.press(topBar("Task workspace"), "Task workspace");
    // The group of those in no workstream begins closed.
    const closed = `[...document.querySelectorAll(".rail .streamNav")].find((g) => g.innerText.trim().startsWith(${q(group)}))?.querySelector("details:not([open]) > summary")`;
    if (await p.run(`Boolean(${closed})`)) await p.press(closed, group);
    await p.until(inList(title, group), `${title} is under ${group} in the Workbench`);
  };

  await owner.designate(project, named.reviewer, "reviewer");
  await team();
  await p.press(leaderButton, "the leader's menu");
  await p.press(item("Lead the shop"), "Lead the shop, to lead");
  await p.until(`${leaderButton}.textContent.includes("Lead the shop")`, "the first leader leads");

  await point("Automatic session organization", async () => {
    await p.press(button("Session organization: Off", ".team-rail"), "Session organization");
    await p.type(field("Session organization", "dialog[open]"), "auto", "the setting");
    await p.press(button("Change to Auto", "dialog[open]"), "Change to Auto");
    await p.until(`${button("Session organization: Auto", ".team-rail")}`, "organization is on Auto");
    await p.press(labelled("Close", "dialog[open]"), "Close");
    // The owner works with three of them as on any day. The leader finds the one that says nothing.
    for (const session of [manual, faq, solo]) await owner.say(session, "Good morning. Please go on.");
    await eventually(
      "the three have a place by their own word",
      async () => (await organization()).sessions.filter((s) => s.place.by === "session").length === 3,
    );
    await owner.say(lead, "Good morning. Who is working on what?");
    await eventually("the leader placed the one that says nothing", async () => (await placeOf(quiet))?.in === "Search");
    const org = await organization();
    assert.deepEqual(org.workstreams.map((w) => w.name).sort(), ["Documentation", "Search"], "one workstream for each kind of work, and no double");
    const places = [
      [manual, "Write the user manual", "Documentation"],
      [faq, "Answer common questions", "Documentation"],
      [solo, "Move the help pages", "Documentation"],
      [quiet, "Rebuild the search index", "Search"],
    ] as const;
    for (const [session, title, name] of places) {
      assert.equal((await placeOf(session))?.in, name, `${title}, by the engine`);
      await inTeam(title, name);
    }
    await p.shot("1-organized-team");
    for (const [, title, name] of places) await inWorkbench(title, name);
    await p.shot("1-organized-workbench");
    return "4 of 4 sessions are in the right workstream, the same in Team and the Workbench. 2 workstreams were made, none twice. The owner only turned it on.";
  });

  await point("Independent sessions outside Team runs", async () => {
    await team();
    assert.deepEqual(await owner.runs(project), [], "there was no run yet");
    for (const title of ["Write the user manual", "Rebuild the search index"])
      await p.until(`${row(title)}?.innerText.includes("Independent")`, `${title} is listed as independent`);
    // The owner gives one of them a task, in no run. Taking it up waits for the owner, and Team says so.
    await owner.createTasks([
      {
        id: "help-pages",
        title: "Move the help pages over",
        objective: "Every page in its new place.",
        project,
        acceptance: ["Every page opens", "Old links lead to the new ones"],
        evidence: [],
      },
    ]);
    await owner.say(solo, "There is a task for you now.");
    await p.until(has("Outside a run", ".team-side"), "its question is under Needs you");
    await p.press(labelled("Open “Move the help pages over” in Plan", ".team-side"), "Open, on its question");
    await p.until(has("Move the help pages over", ".wb"), "the task is open in the Workbench");
    await p.shot("2-its-question-in-plan");
    await p.press(button("Task decisions", ".wb"), "Task decisions");
    await p.press(button("Approve this claim"), "Approve this claim");
    await eventually("it holds the task", async () => (await owner.board()).tasks.some((t: any) => t.id === "help-pages" && t.claim?.holder === solo));
    await owner.say(solo, "Go on, please.");
    await team();
    await p.until(line("Move the help pages", "Ready for review", "Documentation"), "its report is in Team's conversation");
    assert.deepEqual(await owner.runs(project), [], "it took no run");
    await p.shot("2-independent");
    await p.press(row("Search"), "workstream before a run");
    await p.until(has("No messages or updates in this workstream yet.", ".team-scroll"), "empty thread without project messages");
    await p.shot("2-empty-thread");
    await p.press(row("Documentation"), "another workstream before a run");
    const text = "Which documentation is ready?";
    await p.type(composer, text, "thread message before a run");
    await p.run(enter);
    await p.until(line("The first leader here.", text), "the thread has its reply without a run");
    await p.press(transcript("Move the help pages"), "independent session history");
    await p.until(
      `new URL(location.href).searchParams.get("session") === ${q(solo)} && ${has("There is a task for you now.", ".transcript")}`,
      "an independent agent's own messages",
    );
    await p.shot("2-agent-history");
    await team();
    await p.until(line("The first leader here.", text), "return to the same thread");
    await p.press(row("Search"), "empty thread");
    await p.until(has("No messages or updates in this workstream yet.", ".team-scroll"), "no cross-thread messages");
    await p.press(row("All workstreams"), "project view");
    await p.until(line("The first leader here.", text), "thread activity appears in the project view");
    return "a session in no run is listed with its workstream, its question reaches Needs you, and its report is in the conversation.";
  });

  await point("Unified conversation", async () => {
    await team();
    await p.press(button("Start a team run…", ".team-compose"), "Start a team run");
    await p.type(field("Goal", "dialog[open]"), GOAL, "the goal");
    await p.press(button("Start run", "dialog[open]"), "Start run");
    await p.until(line("The leader proposed a plan"), "the leader's plan is in the conversation", 100);
    // What was written to the leader and what it said, what the independent session reported, and the run: one list, in order.
    // The leader's answer repeats what it was asked, so each is known by who the page says it is from.
    const parts = [
      ["Message to the leader", "Good morning. Who is working on what?"],
      ["Lead the shop", "The first leader here."],
      ["Move the help pages", "Ready for review"],
      ["Run goal", GOAL],
      ["The run started."],
      ["The leader proposed a plan"],
    ];
    const lines: string[] = await p.run(`[...document.querySelectorAll(".team-talk > li")].map((l) => l.innerText)`);
    const found = parts.map((texts) => lines.findIndex((l) => texts.every((t) => l.includes(t))));
    assert.ok(!found.includes(-1), `all of it is in the one conversation: ${found.join(", ")} of ${JSON.stringify(lines)}`);
    assert.ok(
      found.every((at, i) => i === 0 || at > found[i - 1]),
      `each is a line of its own, in the order it happened: ${found.join(", ")}`,
    );
    await p.shot("3-conversation");
    return `the leader's words, an independent session's report and the run stand in one list of ${lines.length} lines, in the order they happened.`;
  });

  await point("Direct leader messaging", async () => {
    await team();
    const before = (await posts("/reply")).length;
    const text = "Please keep refunds out of this plan.";
    await p.type(composer, text, "the composer");
    await p.run(enter);
    await p.until(
      `${mine(text)}?.dataset.state === "started" || (${mine(text)} && !${mine(text)}.dataset.state)`,
      "the message was delivered, by the engine's word",
    );
    await p.until(line("The first leader here.", text), "the leader's answer is in the conversation");
    const now = (await posts("/reply")).slice(before);
    assert.deepEqual(
      now.map((s) => [s.path, JSON.parse(s.body).text]),
      [[`/api/sessions/${lead}/reply`, text]],
      "one message, with exactly what was typed, to the session that leads",
    );
    assert.equal(await p.run(`${composer}.value`), "", "the composer is empty again");
    assert.equal(
      await p.run(`[...document.querySelectorAll(".team-line--owner")].filter((l) => l.innerText.includes(${q(text)})).length`),
      1,
      "it stands once in the conversation",
    );
    await p.shot("4-message");
    return "one message went to the leader alone, word for word, and its answer came back into the same conversation.";
  });

  await point("Switching leaders", async () => {
    await team();
    const before = (await posts("/reply")).length;
    const text = "What will you do differently?";
    await p.type(composer, text, "the composer");
    // The change stays on its way for a while. Nothing may be sent to anybody meanwhile.
    await p.hold("/designations");
    await p.press(leaderButton, "the leader's menu");
    await p.press(item("Plan the release"), "Plan the release, to lead");
    await eventually("the change is on its way", async () => (await p.held()) === 1);
    await p.run(enter);
    await sleep(800);
    assert.equal((await posts("/reply")).length, before, "nothing was sent while the leader changed");
    assert.equal(await p.run(`${composer}.value`), text, "what was typed is still there");
    await p.release();
    await p.until(`${leaderButton}.textContent.includes("Plan the release")`, "the header names the new leader");
    // The draft was begun for the leader before. It isn't moved to the new one: the owner says who it goes to.
    await p.until(has("Confirm the recipient again.", ".team-compose"), "the draft is held for the owner to confirm its recipient");
    assert.equal(await p.run(`${sendButton}.getAttribute("aria-disabled")`), "true", "a held draft can't be sent");
    await p.run(enter);
    await sleep(400);
    assert.equal((await posts("/reply")).length, before, "Enter sends nothing while the recipient isn't confirmed");
    await p.press(button("Change", ".team-compose"), "Change");
    await p.until(has("Your draft is saved.", "dialog[open]"), "the recipients, with the draft kept");
    await p.press(picked("Plan the release"), "Plan the release, as the recipient");
    await p.until(
      `${composer}.getAttribute("aria-label")?.includes("Plan the release") && ${sendButton}.getAttribute("aria-disabled") !== "true"`,
      "the composer writes to it",
    );
    assert.equal(await p.run(`${composer}.value`), text, "the draft is as it was typed");
    await p.run(enter);
    await p.until(line("The second leader here.", text), "the new leader's answer");
    assert.deepEqual(
      (await posts("/reply")).slice(before).map((s) => s.path),
      [`/api/sessions/${second}/reply`],
      "the message went to the new leader alone",
    );
    await p.until(line("Leader changed to", "Plan the release"), "the change is said in the conversation");
    await p.until(line("The first leader here."), "the first leader's words are still there");
    // The run goes on under it: the plan of the one before no longer stands, and it proposes its own.
    await eventually(
      "the new leader's own plan waits for the owner",
      async () => {
        const [run] = await owner.runs(project);
        const author = (await owner.plans(run.id)).card?.plan.author;
        return typeof author === "object" && author.session === second;
      },
      100,
    );
    await p.shot("5-leader-changed");
    return "nothing was sent while the change was on its way, then only the new leader got the message. The conversation stayed, and the run went on under it.";
  });

  await point("Workstream creation and filtering", async () => {
    await team();
    await p.press(labelled("New workstream", ".team-rail"), "New workstream");
    await p.type(field("Name", "dialog[open]"), "Launch", "its name");
    await p.press(button("Create workstream", "dialog[open]"), "Create workstream");
    await p.until(row("Launch"), "it is in the left column");
    await p.press(row("Documentation"), "Documentation");
    await p.until(has("Messages and updates for Documentation", ".team-filter"), "the filter is said");
    await p.until(line("Move the help pages", "Ready for review"), "its report is still shown");
    assert.equal(await p.run(`Boolean(${line("The second leader here.")})`), false);
    const text = "Which pages need review?";
    await p.type(composer, text, "Documentation message");
    await p.run(enter);
    await p.until(line("The second leader here.", text), "Documentation answer");
    await p.until(mine(text), "Documentation send matched");
    await p.type(composer, "Draft for Documentation", "draft");
    await p.shot("6-filtered");
    if (shots) {
      for (const theme of ["light", "dark"]) {
        await p.run(`document.documentElement.dataset.theme = "${theme}"`);
        await p.shot("6-" + theme);
        await p.size(480, 800);
        await p.shot("6-narrow-" + theme);
        await p.size(1440, 1000);
      }
      await p.run("delete document.documentElement.dataset.theme");
    }
    await p.press(row("Search"), "Search");
    await p.until(has("Messages and updates for Search", ".team-filter"), "the other filter is said");
    assert.equal(await p.run(`Boolean(${line("Ready for review")})`), false, "a report from Documentation isn't shown under Search");
    assert.equal(await p.run(`Boolean(${line(text)})`), false, "neither question nor answer leaked to Search");
    assert.equal(await p.run(`${composer}.value`), "");
    await p.press(row("Documentation"), "Documentation");
    await p.until(line("The second leader here.", text), "the thread reopens");
    assert.equal(await p.run(`${composer}.value`), "Draft for Documentation");
    await p.type(composer, "", "clear draft");
    // A session's row shows that session in Team. The action beside it opens its actual transcript.
    await p.press(transcript("Plan the release"), "the second leader's own history");
    await p.until(
      `new URL(location.href).searchParams.get("session") === ${q(second)} && ${has(text, ".transcript")}`,
      "the selected agent's actual chat history",
    );
    await team();
    await p.until(line("The second leader here.", text), "the workstream survives navigation");
    await p.press(row("Move the help pages"), "one session, in Team");
    await p.until(has("Move the help pages", ".team-filter"), "one session's filter is said");
    await p.until(line("Move the help pages", "Ready for review"), "its report is shown");
    assert.equal(await p.run(`Boolean(${line("The second leader here.")})`), false, "what the leader said isn't shown under another session");
    // From one session the composer writes to that session, and names it.
    await p.until(`${composer}.getAttribute("aria-label")?.includes("Move the help pages")`, "the composer names the session shown");
    await p.press(row("Rebuild the search index"), "another session");
    await p.until(has("Rebuild the search index", ".team-filter"), "the other session's filter is said");
    assert.equal(await p.run(`Boolean(${line("Ready for review")})`), false, "a report isn't shown under a session that didn't make it");
    await p.press(button("Show everything", ".team-filter"), "Show everything");
    await p.until(line("The run started."), "the whole conversation again");
    assert.ok(
      (await organization()).workstreams.some((w) => w.name === "Launch" && w.madeBy === "owner"),
      "the engine has the owner's workstream",
    );
    return "workstream conversations and drafts stay separate, and an agent opens its own chat.";
  });

  await point("Progress and approval updates", async () => {
    await team();
    await p.press(button("Review the plan", ".team-side"), "Review the plan");
    await p.until(has("Approve revision 2 of the plan?", ".team-main"), "the new leader's plan");
    await p.shot("7-plan");
    await p.press(button("Approve", ".team-main"), "Approve");
    await p.press(chip("Conversation"), "Conversation");
    await p.until(line("You approved the plan"), "the approval is in the conversation");
    // Space goes down on Send in the run, and comes up only when the run is over.
    const held = "Also mention the fees.";
    await p.type(composer, held, "the composer");
    await p.until(canSend, "Send, in the run");
    await p.space(sendButton, "down");
    const before = (await posts("/reply")).length;
    // The agents do the rest. The reviewer sends one task back, and the worker does it again.
    // The workstream's row is one line: its count is at the line's end, beside the button that is the row.
    await p.until(`${row("Checkout")}?.closest(".ui-list-row").innerText.includes("3/3")`, "all three tasks are done in the left column", 240);
    const [run] = await owner.runs(project);
    assert.deepEqual([run.state, run.reason], ["ended", "completed"], "the run ended by itself");
    await p.until(has("3 of 3", ".team-side"), "the overview counts them too");
    for (const [what, texts] of [
      ["a worker that began", ["Build the checkout", "Started."]],
      ["a worker's finished work", ["Build the checkout", "Ready for review"]],
      ["the review that asked for a change", ["Review the shop", "Changes requested"]],
      ["a review that approved", ["Review the shop", "Approved"]],
      ["the end of the run", ["The run ended"]],
    ] as const)
      await p.until(line(...texts), `${what} is in the conversation`);
    await p.until(`document.querySelector(".team").dataset.state === "ended" && ${canSend}`, "the room read again after the run");
    await p.space(sendButton, "up");
    await sleep(800);
    assert.equal((await posts("/reply")).length, before, "a press that began in the run sends nothing after it");
    assert.equal(await p.run(`${composer}.value`), held, "what was typed is still there");
    // A whole press on what is shown now does.
    await p.space(sendButton, "down");
    await p.space(sendButton, "up");
    await p.until(line("The second leader here.", held), "the leader's answer after the run");
    const after = (await posts("/reply")).slice(before);
    assert.deepEqual(
      after.map((s) => {
        const { designation, ...leading } = JSON.parse(s.body).leading;
        return [s.path, leading, typeof designation];
      }),
      [[`/api/sessions/${second}/reply`, { project, run: null }, "string"]],
      "one message, to the one who leads the project outside a run, under the appointment the page read",
    );
    // The independent session's work was reviewed too. Its completion is the owner's word, asked for in Team.
    await p.until(has("Move the help pages over", ".team-side"), "its completion waits under Needs you");
    await p.shot("7-needs-you");
    await p.press(labelled("Open “Move the help pages over” in Plan", ".team-side"), "Open, on its completion");
    await p.press(button("Task decisions", ".wb"), "Task decisions");
    await p.press(button("Confirm done"), "Confirm done");
    await eventually("its task is done", async () => (await owner.board()).tasks.some((t: any) => t.id === "help-pages" && t.status === "done"));
    await team();
    await p.until(has("Nothing needs you", ".team-side"), "nothing waits for the owner any more");
    assert.equal(
      await p.run(`[...document.querySelectorAll(".team-rail .ui-badge, .team-talk .ui-badge")].filter((b) => /needs you|^\\d+$/i.test(b.textContent)).length`),
      0,
      "nor is anything marked so",
    );
    // After the run the room still writes to whoever leads.
    await p.until(
      `${composer}.getAttribute("aria-label")?.includes("Plan the release") && !${composer}.disabled`,
      "the composer writes to the leader after the run",
    );
    await p.shot("7-done");
    return "the plan was approved in Team, 3 of 3 tasks were done and one of them sent back once, and the owner confirmed the independent session's work. A press on Send held while the run ended sent nothing.";
  });

  await point(
    "Switching leaders",
    async () => {
      // The owner changes the leader in another window while a message is on its way from this one, which still shows
      // the one before.
      await team();
      const before = agents.trace.length;
      const text = "Please begin with the refunds.";
      await p.type(composer, text, "the composer");
      await p.until(canSend, "Send");
      await p.hold("/reply");
      await p.run(enter);
      await eventually("the message is on its way", async () => (await p.held()) === 1);
      await owner.designate(project, lead, TEAM_LEADER);
      await p.release();
      await p.until(`${mine(text)}?.dataset.state === "failed"`, "the page says that it wasn't sent");
      await p.until(has("That session no longer leads this project's team. Nothing was sent.", ".team-talk"), "and why");
      await p.until(`${leaderButton}.textContent.includes("Lead the shop")`, "the header names who leads now");
      await p.shot("5-refused");
      // Nobody got it. The owner takes it back, and sends it to the one who leads.
      await sleep(800);
      assert.deepEqual(
        agents.trace.slice(before).filter((t) => t.woken.includes("owner")),
        [],
        "no session got it",
      );
      await p.press(button("Edit it", ".team-line--owner"), "Edit it");
      // The words come back as what they were written for: a leader that leads no more. They are held until the owner
      // says who gets them now, and nothing is sent to the new leader by itself.
      await p.until(`${composer}.value === ${q(text)} && !(${canSend})`, "it is back in the composer, and held");
      await p.until(has("Confirm the recipient again.", ".team-compose"), "the composer asks who gets it now");
      await p.shot("5-held");
      await p.press(button("Change", ".team-compose"), "Change");
      await p.until(has("Your draft is saved.", "dialog[open]"), "the picker, which says that the draft is kept");
      await p.press(
        `[...document.querySelectorAll("dialog[open] .team-pick .ui-list-row-main")].find((b) => b.textContent.includes("Lead the shop"))`,
        "the one who leads now, in the picker",
      );
      await p.until(`${composer}.value === ${q(text)} && ${canSend}`, "the recipient confirmed, with the words as they were");
      await p.run(enter);
      await p.until(line("The first leader here.", text), "the answer of the one who leads");
      assert.deepEqual(
        [...new Set(agents.trace.slice(before).flatMap((t) => (t.woken.includes("owner") ? [t.session] : [])))],
        [lead],
        "it went to the one who leads alone",
      );
      return "a message written while another window changed the leader reached nobody. The page said so, held the words until the owner confirmed the recipient, and the owner sent them to the new leader.";
    },
    ", in another window",
  );

  await point("Manual placement corrections and undo", async () => {
    // The owner moves one that placed itself. Its next word changes nothing.
    await inWorkbench("Answer common questions", "Documentation");
    const place = async (to: string) => {
      await p.press(`document.querySelector(${q(`.rail [data-id="${faq}"]`)})`, "the session, in the Workbench");
      const select = `document.querySelector('.placing select')`;
      await p.until(select, "its place can be chosen");
      const value: string | null = await p.run(`[...${select}.options].find((o) => o.textContent.endsWith(${q(to)}))?.value ?? null`);
      assert.ok(value, `${to} is offered`);
      await p.type(select, value, "Display under");
      await p.press(button("Save placement", ".placing"), "Save placement");
    };
    await place("/ Launch");
    await inWorkbench("Answer common questions", "Launch");
    await p.shot("8-moved-by-hand");
    const turns = agents.trace.length;
    await owner.say(faq, "Please go on.");
    await eventually("it spoke again", async () =>
      agents.trace.slice(turns).some((t) => t.session === faq && t.ended === "finished" && t.calls.some((c) => c.tool === "organize_sessions")),
    );
    assert.deepEqual([(await placeOf(faq))?.in, (await placeOf(faq))?.by], ["Launch", "owner"], "the owner's place stands");
    await team();
    await inTeam("Answer common questions", "Launch");
    // An automatic place is taken back in Team, and it isn't made again.
    const places = async () => {
      await p.press(button("Session organization: Auto", ".team-rail"), "Session organization");
      await p.press(`document.querySelector("dialog[open] summary")`, "Placed automatically");
    };
    await places();
    // Looked at first, from the list: the dialog is gone then, and a setting that was chosen and not saved isn't.
    const setting = field("Session organization", "dialog[open]");
    await p.type(setting, "suggest", "the setting");
    await p.press(button(`${STEADY.id} · Rebuild the search index`, "dialog[open]"), "the session, in the list");
    await p.until(`document.querySelector(".sessionTitle h2")?.textContent === "Rebuild the search index"`, "the session is open");
    assert.equal(await p.run(`Boolean(document.querySelector("dialog[open]"))`), false, "no dialog is left over it");
    await team();
    await places();
    await p.until(`${setting}?.value === "suggest"`, "the choice is still there");
    // Another window turns organization off, and this one gets no answer when it reads the team again. What was left
    // here can't be sent over that, nor a question confirmed that was open already.
    await p.press(button("Undo all", "dialog[open]"), "Undo all");
    const question = (name: string) => button(name, "dialog[open] .ui-confirm");
    await p.until(`${question("Undo all")} && !${question("Undo all")}.disabled`, "it asks first");
    await p.cut("/working-state/runs");
    await owner.settings(project, { organize: "off" });
    await p.until(has("Team not updated", ".team-main"), "the page says that it may be out of date");
    const before = (await posts("/working-state/")).length;
    const change = button("Change to Suggest", "dialog[open]");
    assert.equal(await p.run(`${change}?.disabled`), true, "the setting can't be changed from it");
    assert.equal(await p.run(`${question("Undo all")}?.disabled`), true, "nor is the open question confirmed");
    await p.run(`${change}.click(); ${question("Undo all")}.click(); void 0`);
    await sleep(500);
    assert.equal((await posts("/working-state/")).length, before, "nothing was sent");
    assert.equal((await organization()).policy, "off", "it is as the other window left it");
    await p.shot("8-out-of-date");
    await p.press(question("Cancel"), "Cancel, which still works");
    await p.cut(null);
    await p.until(
      `${button("Session organization: Off", ".team-rail")} && ${setting}?.value === "off"`,
      "read again, the page shows it, and the choice is dropped",
    );
    await p.type(setting, "auto", "the setting");
    await p.press(button("Change to Auto", "dialog[open]"), "Change to Auto");
    await p.until(button("Session organization: Auto", ".team-rail"), "organization is on Auto again");
    const undo = `[...document.querySelectorAll("dialog[open] li")].find((l) => l.innerText.includes("Rebuild the search index"))?.querySelector("button:last-of-type")`;
    await p.until(`${undo}?.textContent.trim() === "Undo"`, "its place can be undone");
    await p.shot("8-undo");
    await p.press(undo, "Undo");
    await eventually("it is in no workstream", async () => (await placeOf(quiet))?.in === null);
    await p.press(labelled("Close", "dialog[open]"), "Close");
    await inTeam("Rebuild the search index", "Not organized yet");
    // The leader asks for the very place the owner took back.
    const asked = "Put “Rebuild the search index” in Search.";
    await owner.say(lead, asked);
    await p.until(line("The first leader here.", asked), "the leader answered");
    assert.deepEqual(insisted, [{ ok: true, session: quiet, name: "Search", outcome: "kept" }], "it asked for that session there, and was told that it stays");
    assert.equal((await placeOf(quiet))?.in, null, "what the owner took back isn't placed again");
    await inTeam("Rebuild the search index", "Not organized yet");
    await inWorkbench("Rebuild the search index", "General sessions");
    // Given back to Agent Connector, the first one goes where its next word puts it.
    await place("Automatic");
    await inWorkbench("Answer common questions", "General sessions");
    await owner.say(faq, "Please go on.");
    await inWorkbench("Answer common questions", "Documentation");
    await team();
    await inTeam("Answer common questions", "Documentation");
    await p.shot("8-corrected");
    return "a place chosen by hand stood against the session's own word, an undone place wasn't made again, and Team and the Workbench agreed each time.";
  });

  const errors = await p.errors();
  if (errors.length) results.push({ point: "The page's own errors", failed: errors.join(" ") }), say(`The page wrote errors: ${errors.join("\n")}`);
} finally {
  stop();
  await page?.close();
  await h.close().catch((error) => {
    results.push({ point: "The test agents", failed: String(error?.message ?? error) });
    say(`The test agents: FAILED. ${error?.stack ?? error}`);
  });
  console.log = log;
}
const failed = results.filter((r) => r.failed);
say(failed.length || results.length < POINTS.length ? `FAILED: ${failed.map((r) => r.point).join(", ") || "it ended early"}.` : "All eight points hold.");
process.exit(failed.length || results.length < POINTS.length ? 1 : 0);
