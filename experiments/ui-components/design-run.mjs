import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import electron from "electron";

const profile = mkdtempSync(join(tmpdir(), "ac-design-"));
try {
  const env = { ...process.env, DESIGN_PROFILE: profile };
  delete env.ELECTRON_RUN_AS_NODE;
  const run = spawnSync(electron, [join(import.meta.dirname, "design-window.cjs")], { env, windowsHide: true, stdio: "inherit", timeout: 180000 });
  if (run.error) throw run.error;
  process.exitCode = run.status ?? 1;
} finally {
  rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
}
