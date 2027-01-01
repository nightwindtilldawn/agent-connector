// The command for deployments and restorations (docs/development-coordination.md):
//
//   node src/deployment/run.ts plan --to <commit>            what moving to that version would do
//   node src/deployment/run.ts plan --back <deployment>      what going back from it would do and lose
//        [--data]  with the ledger as it was, also where that version could read the present one  [--settings a.json,b.json]
//   node src/deployment/run.ts carry <plan>                  asks the owner, then does it
//   node src/deployment/run.ts recover                       settles one that was cut short  [--as-it-is]
//   node src/deployment/run.ts history                       what is on record
//
// `carry` and `recover` run from a copy beside the checkpoints: they replace the very files they were started from, and
// an earlier version may not have them. `--json` gives plain data. The data folder is the engine's (AGENT_CONNECTOR_DATA),
// and the installation is where this file is. `--folder` and `--data-folder` name others: a copy is told both.
import { execFile, spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { dataDirOf } from "../../app/engine.mjs";
import { type Carry, carryOut, recover, Refused, settleAsItIs } from "./carry.ts";
import { type By, type Deployment, DeploymentHistory, type Plan } from "./history.ts";
import { approveInDialog, approveThroughEngine, askInDialog, clean, LocalHost } from "./host.ts";
import { type Ask, planDeployment, planRestoration, type PlanBody, upgraded } from "./plan.ts";
import { backWrong } from "./types.ts";

const COPIED = "AGENT_CONNECTOR_DEPLOY_FROM";
const FOLDERS = ["--folder", "--data-folder"];
/** What a command is about, by whole paths: a copy runs in another folder, and its command may be given in another shell. */
interface Where {
  /** The installation. */
  at: string;
  dataDir: string;
}

/** A plan in the owner's words. The page shows the same facts. */
export function words(plan: Plan): string {
  const b = plan.body as PlanBody;
  const name = (v: PlanBody["from"]) => `${v.commit?.slice(0, 8) ?? "unknown"}${v.branch ? ` (${v.branch})` : ""}`;
  const lines = [
    `${plan.kind === "deployment" ? "Move" : "Go back"} from ${name(b.from)} to ${name(b.to)}.`,
    `Ledger schema: ${b.schema.now ?? "none"}${b.schema.after === b.schema.now ? ", unchanged" : ` to ${b.schema.after ?? "unknown"}`}.`,
    ...(b.pulls.length ? [`Comes in: ${b.pulls.map((p) => (p.number ? `#${p.number}` : p.commit.slice(0, 8))).join(", ")}.`] : []),
    ...(b.without.length ? [`No longer there: ${b.without.map((p) => (p.number ? `#${p.number}` : p.commit.slice(0, 8))).join(", ")}.`] : []),
  ];
  if (b.mode === "code-and-data") {
    lines.push(`The ledger goes back to ${new Date(b.checkpoint?.at ?? 0).toLocaleString()}. What was recorded since then is no longer in it:`);
    for (const l of b.lost)
      lines.push(
        `  ${l.what}: ${l.added} new, ${l.changed} changed, ${l.removed} deleted${l.again ? " (read again by itself)" : l.ongoing ? ", and whatever agents add until the stop" : ""}`,
      );
    if (!b.lost.length) lines.push("  Nothing.");
    const aside = Object.entries(b.aside).map(([what, rows]) => `${what} (${rows})`);
    if (aside.length) lines.push(`Kept for a version that has a place for them: ${aside.join(", ")}.`);
    if (b.settings.length) lines.push(`Settings files that go back too: ${b.settings.join(", ")}.`);
    lines.push("All of it is kept in a checkpoint that is made first.");
  } else if (plan.kind === "restoration") lines.push("The ledger stays: that version can read it as it is.");
  if (b.upgrade.length) lines.push("Its upgrade removes or rewrites records of the ledger:", ...b.upgrade.map((u) => `  ${upgraded(u)}`));
  for (const c of b.checks) lines.push(`${c.ok ? "OK" : "NOT OK"}  ${c.name}: ${c.detail}`);
  for (const w of b.warnings) lines.push(`Note: ${w}`);
  for (const x of b.blockers) lines.push(`In the way: ${x}`);
  return lines.join("\n");
}
export function outcome(d: Deployment): string {
  const down = d.downFrom && d.downTo ? ` It was down for ${Math.round((d.downTo - d.downFrom) / 1000)} s.` : "";
  const said = {
    done: "Done.",
    failed: "It is installed, and something is wrong.",
    undone: backWrong(d) ? "It wasn't carried out. What was there was put back, and something is wrong now." : "It wasn't carried out: what was there is back.",
    running: "Not finished.",
    seen: "Seen.",
  }[d.state];
  const wrong = backWrong(d) ? d.checksAfter.filter((c) => !c.ok).map((c) => ` ${c.name}: ${c.detail}`) : [];
  return `${d.id}: ${said}${down}${d.detail ? ` ${d.detail}` : ""}${wrong.join("")}`;
}

const settling = (file: string, { at, dataDir }: Where) => `node "${file}" recover --folder "${at}" --data-folder "${dataDir}"`;

/**
 * Copies what this needs to where nothing replaces it, and goes on there. This folder alone isn't enough: it reads
 * rules from files all over `src`, and they read others. `main.ts` stays out: without it a copy knows that it is one,
 * also when somebody runs the command below by hand.
 */
function fromCopy(argv: string[], where: Where): Promise<number> {
  const tool = join(where.dataDir, "checkpoints", "tool", `${Date.now()}-${process.pid}`);
  const src = resolve(import.meta.dirname, "..");
  mkdirSync(join(tool, "app"), { recursive: true });
  cpSync(src, join(tool, "src"), { recursive: true, filter: (from) => resolve(from) !== join(src, "main.ts") });
  cpSync(resolve(import.meta.dirname, "../../app/engine.mjs"), join(tool, "app", "engine.mjs"));
  writeFileSync(join(tool, "package.json"), '{ "type": "module" }\n');
  const file = join(tool, "src", "deployment", "run.ts");
  console.log(`If this is cut short, settle it with:\n  ${settling(file, where)}`);
  const args = argv.filter((x, i) => !FOLDERS.includes(x) && !FOLDERS.includes(argv[i - 1] ?? ""));
  const child = spawn(process.execPath, ["--no-warnings", file, ...args, "--folder", where.at, "--data-folder", where.dataDir], {
    // Outside the installation: a folder that is a program's own can't be replaced.
    ...{ cwd: tool, env: { ...process.env, [COPIED]: where.at }, stdio: "inherit", windowsHide: true },
  });
  return new Promise((done) => child.on("exit", (code) => done(code ?? 1)));
}

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  const option = (name: string) => (rest.includes(name) ? (rest[rest.indexOf(name) + 1] ?? null) : null);
  const wrong = (why: string) => {
    console.error(why);
    return 2;
  };
  const original = existsSync(join(import.meta.dirname, "../main.ts"));
  const from = option("--folder") ?? process.env[COPIED] ?? (original ? resolve(import.meta.dirname, "../..") : null);
  const named = option("--data-folder");
  // A copy that somebody runs by hand knows neither, and would look in the usual places.
  if (!from || (!original && !process.env[COPIED] && !named))
    return wrong("This is a copy of the command. Name the installation with --folder, and its data folder with --data-folder.");
  // Made anew it would be empty, and then nothing in it was ever cut short.
  if (rest.includes("--data-folder") && !(named && existsSync(named))) return wrong(`There is no data folder ${named ?? "named"}.`);
  const where: Where = { at: resolve(from), dataDir: resolve(named ?? dataDirOf()) };
  const { at, dataDir } = where;
  // The application that is started, and what asks it, read it from here.
  if (dataDir !== dataDirOf()) process.env.AGENT_CONNECTOR_DATA = dataDir;
  if ((command === "carry" || command === "recover") && !process.env[COPIED] && original) return fromCopy(argv, where);
  mkdirSync(dataDir, { recursive: true });
  const history = new DeploymentHistory(dataDir);
  const host = new LocalHost(dataDir, at);
  const show = (value: unknown, text: string) => console.log(rest.includes("--json") ? JSON.stringify(value) : text);
  try {
    if (command === "history") {
      const all = history.list();
      show(
        all,
        all
          .map(
            (d) =>
              `${new Date(d.startedAt).toLocaleString()}  ${d.kind}  ${d.from.commit?.slice(0, 8) ?? "?"} to ${d.to.commit?.slice(0, 8) ?? "?"}  ${outcome(d)}`,
          )
          .join("\n") || "Nothing on record.",
      );
      return 0;
    }
    if (command === "plan") {
      const by = option("--by");
      const extra = option("--with");
      const ask: Ask = {
        ...{ dataDir, folder: at, start: await host.kind(), by: by ? (JSON.parse(by) as By) : { kind: "unknown" } },
        ...(extra ? (JSON.parse(extra) as Pick<Ask, "checks" | "warnings">) : {}),
      };
      const [to, back] = [option("--to"), option("--back")];
      if (!to === !back) throw new Refused("Name a version with --to, or a deployment to take back with --back.");
      const plan = to
        ? await planDeployment(history, ask, to)
        : await planRestoration(history, ask, back!, { data: rest.includes("--data"), settings: option("--settings")?.split(",") ?? [] });
      show(plan, `Plan ${plan.id}\n${words(plan)}`);
      return 0;
    }
    const carry: Carry = {
      ...{ dataDir, history, host, say: (text) => console.log(text), settle: settling(import.meta.filename, where) },
      approve: async (plan, since) => {
        if (await host.running()) return approveThroughEngine(dataDir, plan, (t) => console.log(t));
        // Asked again while everything stands still: not for long.
        return approveInDialog(plan, since ? `${since} Go on with this?\n\n${words(plan)}` : words(plan), since ? 10 * 60_000 : undefined);
      },
      install: (into) =>
        new Promise((done, fail) =>
          execFile(
            "npm ci --no-audit --no-fund",
            { cwd: into, env: clean(), shell: true, timeout: 20 * 60_000, windowsHide: true, maxBuffer: 1 << 26 },
            (error) => (error ? fail(new Error(`The packages couldn't be installed: ${error.message.split("\n")[0]}`)) : done()),
          ),
        ),
    };
    if (command === "carry" && rest[0]) {
      const d = await carryOut(carry, rest[0]);
      show(d, outcome(d));
      return d.state === "done" ? 0 : 1;
    }
    if (command === "recover") {
      const agreed = (found: string) => askInDialog(`${found}\n\nLeave everything as it is now, and let Agent Connector start again on it?`);
      const d = rest.includes("--as-it-is") ? await settleAsItIs(carry, agreed) : await recover(carry);
      show(d, d ? outcome(d) : "Nothing was cut short.");
      return d && (d.state === "failed" || backWrong(d)) ? 1 : 0;
    }
    throw new Refused("Use: plan, carry, recover or history.");
  } catch (error) {
    if (!(error instanceof Refused)) throw error;
    console.error(error.message);
    return 2;
  } finally {
    history.close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) process.exitCode = await main(process.argv.slice(2));
