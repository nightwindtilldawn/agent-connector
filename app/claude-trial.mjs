// Explicit supervised desktop entry point. No automated prompts or retries.
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { openTrial } from "./claude-trial-host.mjs";

const electron = join(
  import.meta.dirname,
  process.argv[2] === "--worktree" ? "../../../node_modules/electron/dist/electron.exe" : "../node_modules/electron/dist/electron.exe",
);
// Only the optional local launcher supplies the reporting credential.
// Never accept secrets in argv, pass them to Electron, or read a terminal
// with echo enabled. Consume the pipe before launching the desktop.
async function readReporting() {
  if (process.stdin.isTTY) throw Error();
  let line = "";
  for await (const chunk of process.stdin) {
    line += chunk.toString("utf8");
    if (line.length > 4300) throw Error();
  }
  const { workspace, admin } = JSON.parse(line);
  return { workspace, admin };
}
try {
  const args = process.argv.slice(2);
  const reports = args.at(-1) === "--reports";
  if (reports) args.pop();
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0") throw Error();
  if (
    !process.env.LOCALAPPDATA ||
    process.platform !== "win32" ||
    !["", "--worktree", "--worktree --analysis", "--worktree --challenge"].includes(args.join(" "))
  )
    throw Error();
  if (
    readFileSync(join(electron, "../version"), "utf8").trim() !==
    JSON.parse(readFileSync(join(import.meta.dirname, "../package.json"), "utf8")).devDependencies.electron
  )
    throw Error();
  console.log("Opening Claude Agent settings. No paid request is sent until you confirm in the app.");
  await openTrial({
    directory: process.env.LOCALAPPDATA,
    electron,
    transport: (request) => fetch(request),
    analysis: args[1] === "--challenge" ? "challenge" : args[1] === "--analysis",
    reporting: reports ? await readReporting() : undefined,
  });
} catch {
  console.error("Could not open the supervised desktop. Close any other trial window and check your local installation and private Windows storage.");
  process.exitCode = 1;
}
