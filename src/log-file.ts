// While debugging: copy everything the engine prints into engine.log in the
// data folder, so it can be read without the terminal window. On by default
// for now; set AGENT_CONNECTOR_LOG=0 to turn it off. The file starts over past
// 1 MB.
import { appendFileSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { format } from "node:util";

export function logToFile(dataDir: string) {
  if (process.env.AGENT_CONNECTOR_LOG === "0") return;
  mkdirSync(dataDir, { recursive: true });
  const file = join(dataDir, "engine.log");
  const write = (level: string, args: unknown[]) => {
    try {
      if ((statSync(file, { throwIfNoEntry: false })?.size ?? 0) > 1024 * 1024) writeFileSync(file, "");
      appendFileSync(file, `${new Date().toISOString()} ${level} ${format(...args)}\n`);
    } catch {} // the log itself failed: nowhere left to say so
  };
  for (const level of ["log", "warn", "error"] as const) {
    const original = console[level].bind(console);
    console[level] = (...args: unknown[]) => {
      original(...args);
      write(level.toUpperCase().padEnd(5), args);
    };
  }
  console.log(`[engine] started, pid ${process.pid}`);
}
