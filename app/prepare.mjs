// Run before the app starts (start.cmd, npm run app): makes sure Electron can
// start from inside this project.
//
// A folder Codex has worked in carries its Windows sandbox's low-integrity
// label, which every file created inside it inherits, node_modules included.
// Windows starts a program whose file has that label at low integrity, and
// Electron then stops at once (no window, no message, not even --version);
// with only electron.exe fixed, the page's own process still crashes. So
// Electron's files (node_modules\electron\dist) are set back to medium; the
// project folder keeps its label, and Codex's sandbox keeps working there.
// Reinstalling Electron brings the inherited label back, so this runs before
// every start, and only acts when it's there. No administrator rights are
// needed: a file's owner may label it up to their own level.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

const dist = resolve(import.meta.dirname, "..", "node_modules", "electron", "dist");
const exe = join(dist, "electron.exe");

if (process.platform === "win32" && existsSync(exe)) {
  const acl = execFileSync("icacls", [exe], { encoding: "utf8", windowsHide: true });
  if (/Low Mandatory Level/i.test(acl)) {
    execFileSync("icacls", [join(dist, "*"), "/setintegritylevel", "medium", "/T", "/C", "/Q"], { stdio: "ignore", windowsHide: true });
    console.log("Set Electron's files back to medium integrity (this folder carries Codex's low-integrity sandbox label).");
  }
}
