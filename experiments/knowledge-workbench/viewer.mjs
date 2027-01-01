import electron from "electron";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { KnowledgeEnrollment } from "../../src/knowledge/enrollment.ts";
import { OwnerCuration } from "../../src/knowledge/curation.ts";
import { SessionRecords } from "../../src/knowledge/session-records.ts";

export async function rehearse({ db, project, origin, dir, bearer, baseline }) {
  const registry = new KnowledgeEnrollment(db);
  const enrollment = randomUUID();
  registry.change({ action: "enroll", id: enrollment, root: project });
  const owner = new OwnerCuration(db, registry);
  const shared = new SessionRecords(db, registry);
  function add(body) {
    const item = randomUUID();
    owner.change({ action: "submit", item, enrollment, id: item, body, predecessor: null });
    return item;
  }
  const revised = add("Each workstream has a leader.");
  owner.change({ action: "correct", enrollment, item: revised, id: randomUUID(), predecessor: revised,
    body: "A workstream has its own leader and turn budget.", grounds: "Private planning note." });
  const published = owner.read(enrollment, revised).rows[0];
  shared.share(enrollment, published.id, published.digest, randomUUID());
  add("Each worker uses an isolated checkout.");
  add("Budget changes need explicit owner approval.");
  add("Use a distinct session for independent review.");
  const item = add("Share the latest project decisions with the team.");
  const first = owner.read(enrollment, item).rows[0];
  shared.share(enrollment, item, first.digest, randomUUID());
  let predecessor = item;
  function correct(body, grounds) {
    const id = randomUUID();
    owner.change({ action: "correct", item, enrollment, id, body, grounds, predecessor });
    predecessor = id;
  }
  correct("Share project decisions only after owner review.", "Separate review from publication.");
  correct("Sessions can read only the exact revision the owner shared.", "Corrections stay private until shared separately.");
  const latest = owner.read(enrollment, item).rows[0];
  db.prepare("INSERT INTO knowledge_candidates (id,enrollment,collection,audience,item,revision,digest,span_start,span_end,kind,author_unit,proposed_at) VALUES(?,?,?,?,?,?,?,0,?,'observation','Review task',?)")
    .run(randomUUID(), enrollment, randomUUID(), randomUUID(), item, latest.id, latest.digest, latest.body.length, Date.now());
  shared.contribute(enrollment, "Review session", randomUUID(), "The shared copy stayed pinned.", "Compared the two revisions.");
  const out = resolve("dist/viewer");
  mkdirSync(out, { recursive: true });
  const child = spawn(electron, ["experiments/knowledge-workbench/viewer.cjs"], {
    stdio: "inherit", windowsHide: true,
    env: { ...process.env, VIEWER_ORIGIN: origin, VIEWER_APP: bearer, VIEWER_DIR: dir, VIEWER_OUT: out, VIEWER_LABEL: baseline ? "before" : "after" },
  });
  const timeout = setTimeout(() => child.kill(), 180000);
  const trigger = setInterval(() => {
    if (!existsSync(join(dir, "correct"))) return;
    clearInterval(trigger);
    correct("The next correction arrived automatically.", "Live refresh fixture.");
  }, 100);
  try {
    const code = await new Promise((resolve, reject) => child.once("error", reject).once("close", resolve));
    if (code !== 0) throw Error("Memory viewer rehearsal failed.");
  } finally {
    clearTimeout(timeout);
    clearInterval(trigger);
  }
}
