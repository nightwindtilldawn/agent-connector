// The rehearsal of session organization (docs/adr/0008-session-organization.md, M8): one made-up project with 22 top
// sessions of five providers, in the composed engine, on a ledger, a Git repository and logs of its own. No agent is
// started, no provider is asked anything, and nothing is sent. What a session says and how a leader sorts are written
// here, so this shows what Agent Connector makes of agents' words, not how well a model finds them. The leader's part
// decides only by what team_overview answered.
//
// The same world is measured by test/organize-rehearsal.test.ts and shown by `node test/organize-demo.ts`.
import "./team/homes.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Agent } from "../src/agents/types.ts";
import { type Organization, PLAN_SCHEMA } from "../src/api-types.ts";
import { Billing } from "../src/billing.ts";
import { composeEngine } from "../src/compose.ts";
import { type AgentIntegration, Integrations } from "../src/messaging/integration.ts";
import type { AgentSessionPrincipal } from "../src/messaging/principal.ts";
import { ledgerOwners } from "../src/session-hierarchy.ts";
import { initiativeKey } from "../src/workstream-name.ts";
import { REVIEWS, TEAM_LEADER } from "./team-engine.ts";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const TOOLS = ["list_tasks", "claim_task", "report_progress", "release_task", "review_task", "propose_plan", "organize_sessions", "team_overview"];
/** Whose clients have the tools. The other two have none, and are listed as their integrations list them. */
const PROVIDERS: Record<string, { name: string; model: string; tools: boolean }> = {
  claude: { name: "Claude Code", model: "claude-opus-5-6", tools: true },
  codex: { name: "Codex", model: "gpt-5.5-codex", tools: true },
  grok: { name: "Grok", model: "grok-5", tools: true },
  deepseek: { name: "DeepSeek", model: "deepseek-v4", tools: false },
  antigravity: { name: "Antigravity", model: "gemini-3-pro", tools: false },
};

interface Cast {
  title: string;
  /** 0 or 1: a name the user or the client gave. 2: cut from the first prompt. */
  rank: 0 | 1 | 2;
  daysAgo: number;
  /** Where it belongs by the end, by the workstream's theme. Null: a project's General is right. */
  belongs: Theme | null;
  /** Works in the linked worktree. */
  worktree?: true;
}
export type Theme = "checkout" | "mobile" | "docs" | "search" | "release";
/** What a sorting agent takes each theme's words to be. */
const WORDS: Record<Theme, RegExp> = {
  checkout: /checkout|payment|refund|cart/i,
  mobile: /\bios\b|android|mobile|push/i,
  docs: /manual|\bdocs?\b|documentation|guide/i,
  search: /search|index/i,
  release: /release|changelog|launch/i,
};
export const CAST: Record<string, Cast> = {
  "claude:lead": { title: "Lead the shop", rank: 0, daysAgo: 0, belongs: null },
  // Held tasks: placed by them, whether or not they ever say a word.
  "codex:payments": { title: "Payments", rank: 0, daysAgo: 1, belongs: "checkout" },
  "claude:cart": { title: "Cart totals", rank: 1, daysAgo: 0, belongs: "checkout" },
  "codex:ios": { title: "iOS app", rank: 0, daysAgo: 2, belongs: "mobile" },
  "grok:android": { title: "Android build", rank: 1, daysAgo: 1, belongs: "mobile" },
  // Independent: no task, no run. They say what they are for.
  "claude:manual": { title: "Write the user manual", rank: 1, daysAgo: 3, belongs: "docs" },
  "codex:guide": { title: "Setup guide", rank: 1, daysAgo: 2, belongs: "docs" },
  "grok:faq": { title: "faq page for the docs please", rank: 2, daysAgo: 1, belongs: "docs" },
  "claude:search": { title: "Search speed", rank: 0, daysAgo: 1, belongs: "search", worktree: true },
  "codex:reviewer": { title: "Reviews", rank: 0, daysAgo: 0, belongs: "checkout" },
  "grok:quick": { title: "what does this error mean", rank: 2, daysAgo: 0, belongs: null },
  // No tools: placed by what is known of them, or by the leader.
  "deepseek:indexer": { title: "Speed up the index, see PR #31", rank: 0, daysAgo: 4, belongs: "search" },
  "antigravity:ranking": { title: "ranking tweaks", rank: 2, daysAgo: 1, belongs: "search", worktree: true },
  "deepseek:refunds": { title: "Refund flow", rank: 0, daysAgo: 40, belongs: "checkout" },
  "antigravity:push": { title: "Push notifications", rank: 1, daysAgo: 60, belongs: "mobile" },
  "antigravity:checklist": { title: "Release checklist", rank: 0, daysAgo: 20, belongs: "release" },
  "deepseek:unnamed": { title: "can you look at this file for me", rank: 2, daysAgo: 90, belongs: null },
  // Changes what it is for on the way.
  "codex:floater": { title: "Helper", rank: 1, daysAgo: 0, belongs: "checkout" },
  // A second workstream for the same work, made by one that insisted.
  "grok:notes": { title: "Launch notes", rank: 1, daysAgo: 1, belongs: "release" },
  "claude:announce": { title: "Launch announcement", rank: 1, daysAgo: 1, belongs: "release" },
  // Placed by the owner's hand, against what their tasks say.
  "claude:pinned": { title: "Prototype", rank: 0, daysAgo: 5, belongs: "mobile" },
  "codex:general": { title: "Odds and ends", rank: 0, daysAgo: 6, belongs: null },
};
const PINNED = ["claude:pinned", "codex:general"];
/** Of another project, on the same computer: never shown in this one, to anybody. */
export const STRANGER = "claude:stranger";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=Rehearsal", "-c", "user.email=rehearsal@example.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    windowsHide: true,
    stdio: "pipe",
  });

export type OrganizeWorld = Awaited<ReturnType<typeof organizeWorld>>;

export async function organizeWorld(root: string) {
  const home = realpathSync.native(root);
  const [dataDir, folder, logs, tree, elsewhere] = ["data", "shop", "logs", "shop-search", "another"].map((name) => join(home, name));
  for (const dir of [dataDir, folder, logs, elsewhere]) mkdirSync(dir, { recursive: true });
  git(folder, "init", "-q", "-b", "main");
  writeFileSync(join(folder, "README.md"), "# Shop\n");
  git(folder, "add", ".");
  git(folder, "commit", "-q", "-m", "Begin");
  git(folder, "worktree", "add", "-q", "-b", "search", tree);

  const folderOf = (key: string) => (key === STRANGER ? elsewhere : CAST[key]?.worktree ? tree : folder);
  const agents = Object.entries(PROVIDERS).map(
    ([id, { name, model }]): Agent => ({
      id: id as Agent["id"],
      name,
      discover: () => (existsSync(join(logs, id)) ? readdirSync(join(logs, id)).map((f) => join(logs, id, f)) : []),
      parseLine(value: any, line, sink) {
        const { session: sessionId, at, title, rank, cwd, child } = value;
        sink.session({
          sessionId,
          file: line.path,
          cwd,
          at,
          ...(title && { title: { text: title, rank } }),
          parent: child ? { agent: id as Agent["id"], sessionId: child } : "none",
        });
        sink.event({ key: `${sessionId}:${at}`, sessionId, model, at, input: 100, output: 50, reasoning: 0, cacheRead: 0, cacheWrite: 0 }, "replace");
      },
      items: () => [],
    }),
  );
  const sent: string[] = [];
  const open = new Set(Object.keys(CAST).filter((key) => CAST[key].daysAgo < 2));
  const parts = composeEngine({
    ledger: join(dataDir, "ledger.db"),
    dataDir,
    agents,
    freeMemoryMb: () => 100_000,
    freeDiskMb: () => 100_000,
    integrations: (db) => {
      const all = new Integrations({ billing: new Billing(db), ownerOf: ledgerOwners(db, agents) });
      for (const [id, { name, tools }] of Object.entries(PROVIDERS)) {
        const info = (sessionId: string) => ({
          agent: id,
          sessionId,
          title: CAST[`${id}:${sessionId}`]?.title ?? null,
          workspace: folderOf(`${id}:${sessionId}`),
        });
        const mine = Object.keys(CAST)
          .filter((key) => key.startsWith(`${id}:`))
          .map((key) => key.slice(id.length + 1));
        all.register({
          id,
          name,
          teamOverview: true,
          workbench: { state: (sessionId: string) => (open.has(`${id}:${sessionId}`) ? "idle" : "closed") },
          ...(tools && {
            tools: TOOLS,
            identity: { resolve: async () => ({ ok: false, reason: "Not asked here." }), stillMatches: () => false, grantContextKey: () => "none" },
            sessions: {
              eligibility: async (sessionId: string) => ({ ok: true, session: info(sessionId) }),
              folderNow: (s: string) => info(s).workspace,
              list: () => mine.map(info),
            },
            billing: { verify: async () => ({ source: "subscription", paidFallback: false }) },
            turnEvidence: () => "idle",
            delivery: {
              availability: () => ({ ok: true, needsWake: false }),
              turnActive: async () => false,
              observe: () => "observed",
              dispatch: async (sessionId: string, message: { id: string; text: string }) => {
                sent.push(`${id}:${sessionId} ${message.text}`);
                return { state: "queued", receipt: message.id };
              },
            },
          }),
        } as unknown as AgentIntegration);
      }
      return all;
    },
  });
  parts.db.exec("PRAGMA synchronous = OFF");

  const write = (key: string, at: number, more: object = {}) => {
    const [agent, session] = [key.slice(0, key.indexOf(":")), key.slice(key.indexOf(":") + 1)];
    mkdirSync(join(logs, agent), { recursive: true });
    appendFileSync(join(logs, agent, `${session}.jsonl`), `${JSON.stringify({ session, at, cwd: folderOf(key), ...more })}\n`);
  };
  const now = Date.now();
  for (const [key, c] of Object.entries(CAST)) {
    write(key, now - c.daysAgo * DAY - 2 * HOUR, { title: c.title, rank: c.rank });
    write(key, now - c.daysAgo * DAY - 10 * 60_000);
  }
  // A worktree is newer than the sessions made in it here, unless they start now.
  for (const key of Object.keys(CAST).filter((k) => CAST[k].worktree)) parts.db.prepare("SELECT 1").get(), write(key, now + 1000);
  write(STRANGER, now, { title: "Another project's secret plan", rank: 0 });
  for (const child of ["one", "two"]) write(`claude:cart-${child}`, now - HOUR, { child: "cart", title: `Helper ${child}`, rank: 1 });
  parts.engine.discover();
  await parts.engine.poll();
  parts.db.prepare("UPDATE sessions SET started_at = updated_at WHERE cwd = ?").run(tree);
  const registered = parts.projects.register(folder);
  assert.ok(registered.ok);
  const project = registered.root;

  let calls = 0;
  let tasks = 0;
  /** What agents called for organization, and how much they read for it. */
  const spent = { organize: 0, overview: 0, characters: 0 };
  const owner = { actions: [] as string[] };
  const principal = (key: string): AgentSessionPrincipal => ({
    kind: "agent-session",
    agent: key.slice(0, key.indexOf(":")),
    sessionId: key.slice(key.indexOf(":") + 1),
    workspace: folderOf(key),
    evidence: [{ kind: "runtime-corroborated", source: "test" }],
    trust: "corroborated",
  });
  const w = {
    ...parts,
    project,
    folder,
    sent,
    spent,
    owner,
    async call(key: string, name: string, args: Record<string, unknown> = {}): Promise<any> {
      const { agent } = principal(key);
      const tool = parts.tools.get(name);
      assert.ok(tool, `${name} is offered`);
      const answer: any = await tool.run({
        principal: principal(key),
        integration: agent,
        args,
        idempotencyKey: `c${++calls}`,
        meta: undefined,
        grantExpiresAt: 0,
      } as never);
      await parts.workClaims.teamSettled();
      assert.notEqual(answer.ok, false, `${key} ${name}: ${JSON.stringify(answer)}`);
      if (name === "organize_sessions") spent.organize++;
      if (name === "team_overview") spent.overview++;
      if (name === "organize_sessions" || name === "team_overview") spent.characters += JSON.stringify(answer).length + JSON.stringify(args).length;
      return answer;
    },
    view: (): Organization => parts.organizer.view(project),
    pass: () => parts.organizer.tick(),
    /** Something the owner does by hand, which is counted. */
    act(action: Record<string, unknown>) {
      owner.actions.push(String(action.action));
      return parts.workstreams.apply({ expectedRevision: parts.workstreams.snapshot().revision, ...action });
    },
    stream: (name: string) => w.view().workstreams.find((x) => initiativeKey(x.name) === initiativeKey(name))?.id as string,
    /** A task of the owner's plan in a workstream, held and done by a session. */
    async work(
      key: string,
      stream: string,
      title: string,
      more: { evidence?: Array<{ label: string; ref: string }>; hold?: true; blocker?: string; note?: string } = {},
    ) {
      const id = `shop-${++tasks}`;
      const [made] = parts.workingState.create([{ id, title, objective: `${title}.`, project, acceptance: ["It works"], evidence: more.evidence ?? [] }]);
      parts.workstreams.apply({
        action: "place-tasks",
        expectedRevision: parts.workstreams.snapshot().revision,
        workstream: stream,
        tasks: [{ project, id, createdAt: made.createdAt, expectedTaskRevision: made.revision }],
      });
      const { claim } = await w.call(key, "claim_task", { task: id });
      if (more.note) await w.call(key, "report_progress", { claim, note: more.note });
      if (more.blocker) await w.call(key, "report_progress", { claim, progress: "blocked", blocker: more.blocker });
      if (!more.hold) {
        const { proposal } = await w.call(key, "report_progress", {
          claim,
          proposal: { revision: made.revision, evidence: [{ label: "check", ref: "ran it" }] },
        });
        return { id, proposal: proposal as string };
      }
      return { id, proposal: "" };
    },
    /**
     * The leader's turn: it reads list_tasks as it does anyway, and sorts when that says some sessions need a word.
     * It knows only what team_overview answers. Whether it had anything to do.
     */
    async leads(): Promise<boolean> {
      const read = await w.call("claude:lead", "list_tasks");
      if (!read.organization?.sessionsThatNeedAWord) return false;
      const pages: any[] = [];
      for (let cursor: string | undefined; !pages.length || cursor; cursor = pages.at(-1)!.next ?? undefined)
        pages.push(await w.call("claude:lead", "team_overview", cursor ? { cursor } : {}));
      // Those there are, then those that wait for the owner, which have a name and no id yet.
      const streams = [...pages[0].workstreams, ...(pages[0].suggested ?? [])] as Array<{ id?: string; name: string; purpose: string }>;
      const joined = (x: (typeof streams)[number]) => (x.id ? { existing: x.id } : { create: { name: x.name, purpose: x.purpose } });
      const themeOf = (text: string) => (Object.keys(WORDS) as Theme[]).find((t) => WORDS[t].test(text));
      const all = pages.flatMap((p) => p.sessions);
      const sessions = all
        .filter((s: any) => s.needsWord)
        .map((s: any) => {
          const theme = themeOf([s.name, s.purpose].filter(Boolean).join(" "));
          const said = { session: s.session, purpose: s.purpose ?? (s.name ? `Works on: ${s.name}` : "Not known") };
          if (!theme) return said;
          const at = streams.find((x) => WORDS[theme].test(`${x.name} ${x.purpose}`));
          const made = { name: `${theme[0].toUpperCase()}${theme.slice(1)}`, purpose: `Everything about ${theme}` };
          return { ...said, workstream: at ? joined(at) : { create: made } };
        });
      // Two that it takes for the same work become one.
      const merge = (Object.keys(WORDS) as Theme[]).flatMap((theme) => {
        const [into, ...rest] = streams.filter((x) => themeOf(`${x.name} ${x.purpose}`) === theme);
        return rest.flatMap((from) => (from.id && into.id ? [{ from: from.id, into: into.id }] : []));
      });
      // The same for two that only wait: whoever asked for the second is said to belong to the first.
      for (const s of all.filter((x: any) => x.waiting?.create)) {
        const own = streams.find((x) => x.name === s.waiting.create);
        const first = own && streams.find((x) => themeOf(`${x.name} ${x.purpose}`) === themeOf(`${own.name} ${own.purpose}`));
        if (first && first !== own) sessions.push({ session: s.session, purpose: s.purpose ?? "", workstream: joined(first) });
      }
      await w.call("claude:lead", "organize_sessions", { ...(sessions.length > 0 && { sessions }), ...(merge.length > 0 && { merge }) });
      return true;
    },
    /** A session says what it is for. Shown related workstreams, it takes the one whose words are its theme's, or insists. */
    async says(key: string, purpose: string, name: string, insists = false) {
      const about = { name, purpose };
      const ask = (workstream: object) => w.call(key, "organize_sessions", { sessions: [{ purpose, workstream }] }).then((a) => a.results[0]);
      const first = await ask({ create: about });
      if (first.outcome !== "choose") return first;
      const best = first.related[0];
      return ask(insists ? { create: { ...about, distinct: true } } : best.suggested ? { create: { name: best.name } } : { existing: best.id });
    },
    /** What the project looks like against what it should be. `themes`: each workstream's own theme, by its words. */
    measure() {
      const v = w.view();
      const themeOf = (id: string | null) => {
        const s = v.workstreams.find((x) => x.id === id);
        return s ? ((Object.keys(WORDS) as Theme[]).find((t) => WORDS[t].test(`${s.name} ${s.purpose}`)) ?? "none") : null;
      };
      const rows = v.sessions.map((s) => ({ session: s.session, at: themeOf(s.place.workstream), belongs: CAST[s.session]?.belongs ?? null, by: s.place.by }));
      const should = rows.filter((r) => r.belongs !== null);
      const themes = v.workstreams.map((x) => themeOf(x.id));
      return {
        sessions: rows.length,
        shouldHavePlace: should.length,
        placed: should.filter((r) => r.at !== null).length,
        right: should.filter((r) => r.at === r.belongs).length,
        /** In a workstream that isn't theirs, or in one where General is right. */
        wrong: rows.filter((r) => r.at !== null && r.at !== r.belongs).map((r) => r.session),
        missing: should.filter((r) => r.at === null).map((r) => r.session),
        duplicates: themes.length - new Set(themes).size,
        workstreams: v.workstreams.map((x) => x.name),
        waiting: v.waiting.length,
        by: Object.fromEntries([...new Set(rows.map((r) => r.by))].map((by) => [String(by), rows.filter((r) => r.by === by).length])),
      };
    },
    /** The project as its owner has it before organization is turned on: two workstreams, tasks done, two placed by hand. */
    async before() {
      parts.workClaims.setSettings(project, { mode: "allow", team: "ask" });
      const checkout = w.act({ action: "create", project, name: "Checkout" }).workstream as string;
      const mobile = w.act({ action: "create", project, name: "Mobile app" }).workstream as string;
      const paid = await w.work("codex:payments", checkout, "Take card payments", {
        evidence: [{ label: "PR", ref: "#12" }],
        note: "The sandbox takes cards now.",
      });
      await w.work("codex:payments", checkout, "Refund an order");
      await w.work("claude:cart", checkout, "Round the totals", { hold: true, blocker: "Which currency rounds down?" });
      await w.work("codex:ios", mobile, "Sign in on iOS");
      const android = await w.work("grok:android", mobile, "Build for Android", { note: "Builds, and the tests are next." });
      await w.work("claude:pinned", checkout, "Prototype a cart drawer");
      await w.work("codex:general", checkout, "Look at an odd total");
      w.act({ action: "place-sessions", sessions: ["claude:pinned"], target: { kind: "workstream", workstream: mobile } });
      w.act({ action: "place-sessions", sessions: ["codex:general"], target: { kind: "general", project } });
      await parts.workClaims.designate(project, "claude:lead", TEAM_LEADER);
      w.reviewer = (await parts.workClaims.designate(project, "codex:reviewer", REVIEWS)).designation;
      // One reviewer for the work of two workstreams.
      w.reviews = [paid.proposal, android.proposal];
      return { checkout, mobile };
    },
    reviews: [] as string[],
    reviewer: "",
    /** Everything the agents do from then on, in turns they are in anyway. */
    async days({ checkout }: { checkout: string }, seen: (step: string) => void = () => {}) {
      w.pass();
      seen("the records alone, before any agent said a word");
      await w.says("claude:manual", "Write the user manual", "Documentation");
      await w.says("codex:guide", "Write the setup guide of the documentation", "Docs");
      await w.says("grok:faq", "Answer common questions in the documentation", "documentation");
      await w.says("claude:search", "Make search fast, PR #31", "Search speed");
      for (const proposal of w.reviews) await w.call("codex:reviewer", "review_task", { proposal, designation: w.reviewer });
      await w.call("codex:reviewer", "organize_sessions", {
        sessions: [{ purpose: "Review what is proposed, checkout first", workstream: { existing: checkout }, also: [w.stream("Mobile app")] }],
      });
      await w.call("grok:quick", "organize_sessions", { sessions: [{ purpose: "Explain one error message" }] });
      await w.says("codex:floater", "Proofread the documentation", "Proofreading");
      await w.says("grok:notes", "Write what is new for the launch", "Launch notes");
      await w.says("claude:announce", "Announce the launch", "Announcement of the launch", true);
      w.pass();
      seen("the sessions that have the tool said what they are for");
      while (await w.leads());
      w.pass();
      seen("the leader sorted the rest, old sessions included");
      await w.work("codex:floater", checkout, "Show the refund state");
      await w.work("codex:floater", checkout, "Cancel a refund");
      w.pass();
      while (await w.leads());
      seen("one session took up other work");
      // A run in one workstream. The sessions it doesn't name go on as they were.
      const lead = (parts.db.prepare("SELECT id FROM work_designations WHERE session = 'claude:lead' AND state = 'live'").get() as { id: string }).id;
      const run = parts.teamRuns.start(project, { goal: "Cards in every country", leader: lead });
      const plan = {
        schema: PLAN_SCHEMA,
        workstream: { existing: checkout },
        tasks: [
          {
            key: "tax",
            title: "Work out the tax",
            objective: "Tax by country.",
            acceptance: ["Every country has a rate"],
            dependencies: [],
            agent: "codex:payments",
            reviewer: "codex:reviewer",
          },
          {
            key: "show",
            title: "Show the tax",
            objective: "The cart shows it.",
            acceptance: ["The cart shows the tax"],
            dependencies: ["tax"],
            agent: "claude:cart",
            reviewer: "codex:reviewer",
          },
        ],
      };
      await w.call("claude:lead", "propose_plan", { run: run.id, designation: lead, plan });
      const waiting = parts.teamPlans.waitingFor(run.id)!;
      parts.teamPlans.approve(waiting.id, waiting.revision);
      await parts.workClaims.teamSettled();
      w.pass();
      while (await w.leads());
      seen("while a Team run is open in one workstream");
    },
    close() {
      parts.db.close();
    },
  };
  return w;
}
export { PINNED };
