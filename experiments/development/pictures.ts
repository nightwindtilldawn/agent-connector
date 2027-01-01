// Pictures of the Development section for review (docs/ui-components.md, "Review checklist"), taken while the acceptance
// rehearsal goes on (test/development-rehearsal.ts): what the owner sees at each point of it.
//
//   npm run build:web
//   node experiments/development/pictures.ts <folder> [electron.exe] [name,name]
//
// The engine, its agents and the repository are the rehearsal's own, in temporary folders. The page is the build in
// dist/web, in a hidden window that signs in as the desktop app does. <point>-<theme>-<width>.png. It also checks that
// nothing is wider than its window and that every control has a name.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { appBearer } from "../../app/engine.mjs";
import { openRehearsal, rehearse, type Step } from "../../test/development-rehearsal.ts";
import { quietly } from "../../test/team/harness.ts";
import { lab } from "./lab.ts";

const root = resolve(import.meta.dirname, "../..");
const out = resolve(process.argv[2] ?? join(tmpdir(), "development-pictures"));
const electron = process.argv[3] ?? ((await import("electron")) as unknown as { default: string }).default;
const only = process.argv[4]?.split(",");
const wanted = (name: string) => !only || only.includes(name);
mkdirSync(out, { recursive: true });

/** What to photograph after which step: the part of the page, and what it has to say by then. */
const SHOTS: Partial<Record<Step, Array<{ name: string; where: "project" | "team"; tab?: string; press?: string; says: string; open?: string }>>> = {
  "set-up": [{ name: "settings", where: "project", tab: "Settings", says: "Corrections" }],
  "early-conflict": [
    { name: "project-details", where: "project", says: "Open development" },
    { name: "team", where: "team", says: "Open development" },
    { name: "conflict", where: "project", tab: "Branches", says: "Conflict", open: "Evidence" },
  ],
  "ci-failed": [{ name: "failed-check", where: "project", tab: "Branches", says: "the history keeps its order" }],
  "integration-failed": [{ name: "integration-failed", where: "project", tab: "Integration", says: "together" }],
  "integration-passed": [{ name: "integration-passed", where: "project", tab: "Integration", says: "Passed" }],
  "restoration-planned": [
    { name: "deployments", where: "project", tab: "Deployments", says: "It can't start" },
    { name: "going-back", where: "project", tab: "Deployments", press: "See what going back would do", says: "Run this in a terminal" },
  ],
  "back-to-the-start": [{ name: "taken-back", where: "project", tab: "Deployments", says: "Details", open: "Details" }],
};

const failures = await quietly(() =>
  lab(async (scope) => {
    const r = await openRehearsal(scope, { webDir: join(root, "dist", "web") });
    // The rehearsal installs a clone of the project. The page shows deployments in the project it is installed from, as
    // an installation that is the project's own checkout is.
    const { page } = r.deploy;
    const view = page.view.bind(page);
    page.view = () => ({ ...view(), folder: r.project });
    const profile = mkdtempSync(join(tmpdir(), "ac-dev-pictures-"));
    const child = spawn(electron, [join(import.meta.dirname, "pictures.cjs")], {
      stdio: ["ignore", "inherit", "inherit", "ipc"],
      windowsHide: true,
      env: { ...process.env, PICTURES_OUT: out, PICTURES_PROFILE: profile, PICTURES_HOME: homedir(), PICTURES_TEMP: tmpdir() },
    });
    const gone = new Promise<number | null>((done) => child.once("exit", done));
    const show = (shot: object): Promise<string[]> =>
      new Promise((done, fail) => {
        void gone.then((code) => fail(new Error(`The window closed (${code}).`)));
        child.once("message", (m: { problems: string[]; error?: string }) => (m.error ? fail(new Error(m.error)) : done(m.problems)));
        // The harness's own key and run: the window signs in to it as the app does.
        const { workbenchKey, instance } = r.h as unknown as { workbenchKey: string; instance: string };
        child.send({ ...shot, project: r.project, origin: `http://127.0.0.1:${(r.h as unknown as { live: { port: number } }).live.port}`, bearer: appBearer(workbenchKey, { pid: process.pid, instance }) });
      });
    const problems: string[] = [];
    try {
      // The owner is asked five times. The first is a deployment, the last the way back with the data as it was.
      let asked = 0;
      r.asked = async () => {
        const name = { 1: "approval", 5: "approval-loss" }[++asked];
        if (name && wanted(name)) problems.push(...(await show({ name, where: "approvals", says: "Agent Connector" })));
      };
      await rehearse(r, async (step) => {
        for (const shot of (SHOTS[step] ?? []).filter((s) => wanted(s.name))) {
          problems.push(...(await show(shot)));
          console.log(`${step}: ${shot.name}`);
        }
      });
    } finally {
      child.disconnect();
      await gone;
      await r.h.close();
    }
    return problems;
  }),
);
console.log(failures.length ? `Problems:\n${failures.join("\n")}` : `Every picture was taken, in ${out}. Nothing is wider than its window.`);
if (failures.length) process.exitCode = 1;
