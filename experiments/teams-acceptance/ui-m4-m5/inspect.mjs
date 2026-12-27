// Run from the repo root after npm run build:web. No installed engine, client or persistent user profile.
import { HOMES_ROOT } from "../../../test/team/homes.ts";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { join, resolve } from "node:path";
import { mkdirSync } from "node:fs";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { appBearer } from "../../../app/engine.mjs";
import { watchTurns } from "../../../src/compose.ts";
import { Requests } from "../../../src/requests.ts";
import { startServer } from "../../../src/server.ts";
import { organizeWorld } from "../../../test/organize-world.ts";

const root = join(HOMES_ROOT, "demo");
mkdirSync(root);
const w = await organizeWorld(root);
const key = randomBytes(32).toString("hex"),
  instance = randomBytes(16).toString("hex");
watchTurns(w);
const server = startServer({
  ...w,
  dataDir: join(root, "data"),
  externalShutdown: true,
  requests: new Requests(),
  webDir: resolve("dist/web"),
  port: 47379,
  workbenchKey: key,
  instance,
});
try {
  await once(server, "listening");
  await w.before();
  w.workstreams.observe("all");
  for (const t of w.workClaims.board(true).tasks) if (["shop-4", "shop-5"].includes(t.id)) w.workClaims.revokeClaim(t.claim.id);
  w.act({ action: "create", project: w.project, name: "Release checklist" });
  const child = spawn(createRequire(import.meta.url)("electron"), [join(import.meta.dirname, "inspect-window.cjs")], {
    stdio: "inherit",
    windowsHide: true,
    timeout: 240000,
    env: {
      ...Object.fromEntries(
        ["SystemRoot", "WINDIR", "PATH", "COMSPEC", "PATHEXT", "TEMP", "TMP", "SystemDrive", "ProgramFiles", "ProgramFiles(x86)"].map((k) => [
          k,
          process.env[k],
        ]),
      ),
      USERPROFILE: root,
      LOCALAPPDATA: root,
      APPDATA: root,
      HOME: root,
      PROFILE: root,
      LAB: "http://127.0.0.1:" + server.address().port,
      KEY: appBearer(key, { pid: process.pid, instance }),
      ELECTRON_RUN_AS_NODE: undefined,
    },
  });
  const [code] = await once(child, "exit");
  process.exitCode = code ?? 1;
} finally {
  server.close();
  server.closeAllConnections();
  w.close();
}
