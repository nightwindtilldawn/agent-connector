// Adoption by a run's leader, in the Team room (docs/team-adoption.md, "By the run's leader"). Run with capture.mjs
// --only room --room adoption. Every request goes to the private, synthetic engine: three workstreams with their own
// leaders and runs, one free session and one more that reviews. The walk is in the run of one workstream, whose plan
// has one task; beside it, in the same workstream, tasks are under way that no run has.
//
// It follows the policy's term for adoption: offered off, set with the keyboard and with the pointer, saved, and read
// back in what the page says is allowed, off and on. Then the leader's own requests, played through its tool on the
// engine: a task it adopted, tasks that were left for the owner with the reasons, and more of them than the page
// lists. The owner's part is pressed in the page.
//
// With `pictures` (capture.mjs --pictures) it takes its pictures of any build of the page, an earlier one too, and
// checks nothing that an earlier build doesn't have: where a part isn't in that build, the picture is of the place
// where it would be.
module.exports = async (tools) => {
  const { ask, open, room, run, wait, focused, check, tap, mouse, click, field, says, row, sleep, pictures } = tools;
  const SIDE = ".team-side";
  const WORKSTREAM = "Checkout";
  const LEADS = "Codex · Auth";
  const HOLDS = "Claude Code · Docs and reviews";
  const REVIEWS = "Claude Code · Second reviewer";

  // ---- the section and its parts ----
  const SECTION = `[...document.querySelectorAll(${JSON.stringify(`${SIDE} details`)})].find((d) => d.querySelector(":scope > summary")?.textContent.includes("Without asking"))`;
  const summary = (text) => `[...(${SECTION}?.querySelectorAll("summary") ?? [])].find((s) => s.textContent.includes(${JSON.stringify(text)}))`;
  const section = (text) => `Boolean(${SECTION}?.textContent.includes(${JSON.stringify(text)}))`;
  const box = (label) =>
    `[...(${SECTION}?.querySelectorAll("label.ui-checkbox") ?? [])].filter((l) => l.querySelector(":scope > span")?.firstChild?.textContent.trim() === ${JSON.stringify(label)})[0]?.querySelector("input")`;
  const number = (label) => field(label, SIDE);
  /** A line of the section that is exactly this. */
  const line = (text) => `[...(${SECTION}?.querySelectorAll("p") ?? [])].some((p) => p.textContent.trim() === ${JSON.stringify(text)})`;
  /** The paragraph that says this, or begins a part of the form. */
  const para = (text) => `[...(${SECTION}?.querySelectorAll("p") ?? [])].find((p) => p.textContent.includes(${JSON.stringify(text)}))`;
  const heading = (text) => `[...(${SECTION}?.querySelectorAll("strong") ?? [])].find((s) => s.textContent.trim() === ${JSON.stringify(text)})`;
  const notice = (tone) => `${SECTION}?.querySelector(${JSON.stringify(`.ui-notice--${tone}`)})`;
  const hasFocus = () => run(`(() => { const el = document.activeElement; const l = el?.labels?.[0]; return l ? (l.querySelector(":scope > span")?.firstChild?.textContent ?? l.textContent).trim() : String(el?.tagName); })()`);
  const SAVE = (text) => `[...(${SECTION}?.querySelectorAll("button") ?? [])].find((b) => b.textContent.trim() === ${JSON.stringify(text)})`;
  const same = (a, b, what) => check(JSON.stringify(a) === JSON.stringify(b), `${what}: ${JSON.stringify(a)}, not ${JSON.stringify(b)}`);
  const pictured = require("./pictured.cjs")(tools, { room: "adoption", heard: () => ["lead", "auth", "mobile", "docs", "second"] });
  const openForm = async (text) => {
    await wait(summary(text), text);
    if (!(await run(`${summary(text)}.parentElement.open`))) await click(summary(text), text);
    await wait(`${summary(text)}.parentElement.open`, `${text}, open`);
  };
  const view = (id) => ask({ step: "autonomy-view", run: id });
  /** The engine's own reading again, in the page. */
  const refresh = async () => {
    await click(SAVE("Refresh"), "Refresh");
    await sleep(350);
    await wait(`!${SAVE("Refresh")}?.disabled`, "the section read again");
  };

  const ADOPT = "Let the leader adopt work that is already under way";
  const ROUNDS = "Let the leader manage review rounds";
  const GRACE = "A session counts as gone after";
  const ALLOWS = "The leader can bring a task that is already under way into the run, as it is. You confirm its completion, and a disputed task waits for you.";
  const ALLOWS_NONE = "The leader adopts no task: work under way outside the run stays outside it.";
  const LIMITS = "A session counts as gone after 10 minutes.";
  /** The term's own box, or in a build that doesn't have it the field it would stand before. */
  const TERM = pictures ? `(${box(ADOPT)} ?? ${number(GRACE)})` : box(ADOPT);
  /** A line of what is allowed, or in a build that doesn't say it the line it would stand before. */
  const allowed = (text) => (pictures ? `(${para(text)} ?? ${para(LIMITS)})` : para(text));

  await open({ web: "this" });
  const streams = await ask({ step: "coordinator-begin" });
  const second = await ask({ step: "session-joins", player: "second", agent: "claude", title: "Second reviewer", stream: streams[0] });
  const keys = await ask({ step: "autonomy-keys" });
  const COUPONS = "Apply a coupon code at checkout, also when the basket holds a gift card and a subscription that renews in the same month";
  const { run: RUN, designation, claims } = await ask({
    step: "workstream-work",
    stream: streams[0],
    reviewer: second,
    tasks: [["taxes", "Verify the tax tables", "docs"]],
    outside: [
      ["receipts", "Send a receipt after checkout", "docs"],
      ["coupons", COUPONS, "mobile", { by: "second", finding: "A gift card is charged twice." }],
      ["invoice", "Number the invoices", "auth"],
    ],
  });
  await room();
  await click(row(WORKSTREAM));
  await wait(says(WORKSTREAM, ".team-main h1"), "the workstream");
  await wait(SECTION, "Without asking, in the workstream's overview");
  await click(summary("Without asking"), "Without asking");
  await wait(section("Nothing is allowed without asking."), "nothing is allowed");

  // ---- the term in the form: offered, off, with what it does and what it leaves to the owner ----
  await openForm("Allow for a night");
  await wait(number("For"), "the form");
  if (!pictures) {
    check((await run(`${box(ADOPT)}?.checked`)) === false, "Adoption isn't offered, or is ticked before the owner ticked it");
    check(await run(section("its holder, its claim and its reviews stay, and you confirm its completion.")), "The form doesn't say what an adopted task keeps");
    check(await run(section("Anything disputed stays where it is and is listed here for you. Off, the leader can only read what is under way.")), "The form doesn't say what stays the owner's");
    // It stands between the review rounds and the two numbers, in the order the form reads.
    await focused();
    await run(`${box(ROUNDS)}.focus(); void 0`);
    await tap("Tab");
    same(await hasFocus(), ADOPT, "Tab from the box before it");
    await tap("Tab");
    same(await hasFocus(), GRACE, "Tab from the box for adoption");
  }
  await pictured("form-off", TERM, { block: "center" });

  // ---- saved without it: what is allowed says that the leader adopts nothing ----
  await click(SAVE("Allow"), "Allow");
  await wait(section("Allowed until"), "what the owner allowed");
  if (!pictures) {
    same((await view(RUN)).policy.adoption, false, "The term, as the engine holds it before the owner ticked it");
    check(await run(line(ALLOWS_NONE)), "What is allowed doesn't say that the leader adopts nothing");
    // The leader's request is refused while the term is off, and nothing is recorded of it.
    const refused = await ask({ step: "leader-adopts", by: "auth", run: RUN, designation, task: "receipts", claim: claims.receipts, request: "walk-off" });
    check(refused.ok === false && refused.code === "not-allowed", `The engine let a leader adopt with the term off: ${JSON.stringify(refused)}`);
    same((await view(RUN)).adoptions ?? [], [], "A refused request was recorded as an adoption");
  }
  await pictured("allowed-off", allowed(ALLOWS_NONE), { block: "center" });

  // ---- set over what stands: with the keyboard, then with the pointer ----
  await openForm("Change what is allowed");
  await wait(section("Leave empty to keep the end at"), "the form over what stands");
  if (!pictures) {
    check((await run(`${box(ADOPT)}.checked`)) === false, "The form over a policy without the term shows it ticked");
    await focused();
    await run(`${box(ROUNDS)}.focus(); void 0`);
    await tap("Tab");
    await tap("Space", " ");
    check(await run(`${box(ADOPT)}.checked`), "Space didn't tick the term");
    await run(`${box(ADOPT)}.scrollIntoView({ block: "center" }); void 0`);
    await mouse(box(ADOPT));
    check(!(await run(`${box(ADOPT)}.checked`)), "The pointer didn't untick the term");
    await mouse(box(ADOPT));
    check(await run(`${box(ADOPT)}.checked`), "The pointer didn't tick the term again");
    // The keyboard's focus is on the box, and is drawn there: a ring of its own, apart from the tick.
    await run(`${box(ROUNDS)}.focus(); void 0`);
    await tap("Tab");
    same(await hasFocus(), ADOPT, "What has the focus once the term is set");
    check(await run(`${box(ADOPT)}.matches(":focus-visible")`), "The keyboard's focus on the box isn't one the page draws");
    same((await view(RUN)).policy.adoption, false, "The term was written before the owner pressed Change");
  }
  await pictured("form-on", TERM, { block: "center" });
  if (pictures) {
    // An earlier build can't say the term: the same policy is written from elsewhere, as another window would.
    await ask({ step: "policy-writes", run: RUN, change: { adoption: true, workers: [keys.docs, second] } });
    await refresh();
  } else {
    await click(SAVE("Change"), "Change");
    await wait(line(ALLOWS), "the term, in what is allowed");
    same((await view(RUN)).policy.adoption, true, "The term, as the engine holds it");
    check(!(await run(line(ALLOWS_NONE))), "What is allowed still says that the leader adopts nothing");
    // The sessions the run names are the owner's list: written from another window, the term stays as the page set it.
    const listed = await ask({ step: "policy-writes", run: RUN, change: { workers: [keys.docs, second] } });
    check(typeof listed.revision === "number", `The sessions the run names weren't written: ${JSON.stringify(listed)}`);
    await refresh();
    same((await view(RUN)).policy.adoption, true, "The term after another write of the policy");
  }
  await pictured("allowed", allowed(ALLOWS), { block: "center" });
  const revision = (await view(RUN)).policy.revision;

  // ---- the leader adopts a task that is under way: who, when, under which revision ----
  const adopted = await ask({ step: "leader-adopts", by: "auth", run: RUN, designation, task: "receipts", claim: claims.receipts, request: "walk-1" });
  check(adopted.outcome === "adopted", `The undisputed task wasn't adopted: ${JSON.stringify(adopted)}`);
  await refresh();
  const ADOPTED = heading("Adopted by the leader");
  if (!pictures) {
    await wait(ADOPTED, "what the leader adopted");
    const said = await run(`${ADOPTED}.parentElement.textContent`);
    check(said.includes(`Send a receipt after checkout · ${LEADS} adopted it at `) && said.includes(`, under what you allowed as revision ${revision}. It kept its holder and its reviews.`), `What the leader adopted isn't said with who, when and the revision: ${said}`);
    check(!(await run(`Boolean(${notice("warning")})`)), "Something is said to wait with nothing left for the owner");
    // Its holder and its claim are as they were, and it is one of the run's tasks now.
    same(await ask({ step: "claim", claim: claims.receipts }).then((c) => c.state), "active", "The adopted task's claim");
  }
  await pictured("adopted", pictures ? allowed(ALLOWS) : ADOPTED, { block: "center" });

  // ---- disputed work stays where it is, and waits for the owner with the reasons ----
  const left = [
    await ask({ step: "leader-adopts", by: "auth", run: RUN, designation, task: "coupons", claim: claims.coupons, request: "walk-2" }),
    await ask({ step: "leader-adopts", by: "auth", run: RUN, designation, task: "invoice", claim: claims.invoice, request: "walk-3" }),
  ];
  same(left.map((l) => [l.outcome, l.reasons]), [["left", ["holder-outside", "changes-requested"]], ["left", ["own-task"]]], "What the engine left for the owner, and why");
  await refresh();
  const WAITS = notice("warning");
  if (!pictures) {
    await wait(`${WAITS}?.textContent.includes("Work the leader asked to adopt waits for you")`, "what waits for the owner");
    const waiting = await run(`[...${WAITS}.parentElement.querySelectorAll("p.ui-card-help")].map((p) => p.textContent)`);
    // Newest first, each with the engine's fixed words for why, and never an agent's.
    check(waiting.length === 2 && waiting[0].startsWith(`Number the invoices · ${LEADS} asked to adopt it at `) && waiting[0].endsWith("It stays where it is: the leader holds it itself."), `The leader's own task isn't said to wait: ${JSON.stringify(waiting)}`);
    check(waiting[1]?.startsWith(`${COUPONS} · ${LEADS} asked to adopt it at `) && waiting[1].endsWith("It stays where it is: its holder isn't a session this run names; a review asked for changes."), `A task with two reasons isn't said with both: ${JSON.stringify(waiting)}`);
    check(await run(`${WAITS}.textContent.includes("Each task stays where it is, with its holder, until you settle what is disputed or adopt it yourself. The rest of the run goes on.")`), "The page doesn't say what the owner can do about what waits");
    // What waits is above what was adopted, and neither names a session the owner isn't shown.
    check(await run(`Boolean(${WAITS}.compareDocumentPosition(${ADOPTED}) & Node.DOCUMENT_POSITION_FOLLOWING)`), "What waits for the owner is under what was adopted");
    check(![HOLDS, REVIEWS].some((name) => waiting.join(" ").includes(name)), `What waits names the task's holder or reviewer: ${JSON.stringify(waiting)}`);
    // Asked again, the engine answers what it recorded: nothing is listed twice.
    const again = await ask({ step: "leader-adopts", by: "auth", run: RUN, designation, task: "coupons", claim: claims.coupons, request: "walk-2" });
    check(again.outcome === "left", `A repeated request: ${JSON.stringify(again)}`);
    same((await view(RUN)).adoptions.length, 3, "What the run's history holds of its leader's requests");
  }
  await pictured("waits", pictures ? allowed(ALLOWS) : WAITS, { block: "start" });
  if (!pictures) await pictured("waits-with-adopted", ADOPTED, { block: "end" });

  // ---- more than the page lists: the rest is said by its number ----
  const more = Array.from({ length: 11 }, (_, i) => [`stock-${i + 1}`, `Count the stock of warehouse ${i + 1}`, "mobile"]);
  const { claims: counted } = await ask({ step: "workstream-work", stream: streams[0], outside: more, claimsEach: 20 });
  for (const [i, [task]] of more.entries()) {
    const asked = await ask({ step: "leader-adopts", by: "auth", run: RUN, designation, task, claim: counted[task], request: `walk-more-${i}` });
    check(asked.outcome === "left", `One more task wasn't left for the owner: ${JSON.stringify(asked)}`);
  }
  await refresh();
  if (!pictures) {
    await wait(`${WAITS}?.parentElement.querySelectorAll("p.ui-card-help").length === 13`, "twelve tasks that wait, and the line for the rest");
    const rest = await run(`[...${WAITS}.parentElement.querySelectorAll("p.ui-card-help")].at(-1).textContent`);
    check(rest === "1 more is in the project's report.",`The task the page doesn't list isn't said by its number: ${rest}`);
    same((await view(RUN)).adoptions.filter((a) => a.waits).length, 13, "The tasks that wait, as the engine holds them");
  }
  await pictured("waits-many", pictures ? allowed(ALLOWS) : WAITS, { block: "start" });
  if (!pictures) await pictured("waits-many-end", `[...${WAITS}.parentElement.querySelectorAll("p.ui-card-help")].at(-1)`, { block: "center" });

  // ---- withdrawn: nothing more is adopted, and what waits still waits ----
  if (!pictures) {
    await ask({ step: "policy-withdrawn", run: RUN });
    await refresh();
    await wait(section("You withdrew what you allowed."), "what was allowed, withdrawn");
    const late = await ask({ step: "leader-adopts", by: "auth", run: RUN, designation, task: "stock-1", claim: counted["stock-1"], request: "walk-late" });
    check(late.ok === false, `The engine let a leader adopt after the owner withdrew the policy: ${JSON.stringify(late)}`);
    check(await run(`${WAITS}?.textContent.includes("Work the leader asked to adopt waits for you")`), "What waited for the owner is gone with the policy");
  }
};
