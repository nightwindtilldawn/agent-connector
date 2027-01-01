// Cursor's desktop host records a client token-ring snapshot without a session or
// request ID. It can describe the latest reading, never an additive ledger event.
import { closeSync, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import type { CursorReading } from "../api-types.ts";
import { usageCounts } from "./grok-build-usage.ts";

const tailBytes = 512 * 1024;
const entry =
  /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z) DEBUG Setting token details for client token ring meta=\{(?:(?:module_\w+|serving|harness_revision): "[^"\\\r\n]{0,160}", )*loop: "local_loop", action: "\w{1,64}", modelName: "([a-zA-Z0-9][a-zA-Z0-9._-]{0,99})", usedTokens: (\d+), maxTokens: (\d+), inputTokens: (\d+), outputTokens: (\d+), cacheReadTokens: (\d+), cacheWriteTokens: (\d+)\}$/;

function latest(text: string) {
  // A concurrent append may end halfway through a record.
  const lines = text.split(/\r?\n/);
  let newest: CursorReading | undefined;
  for (let i = lines.length - 2; i >= 0; i--) {
    const line = lines[i];
    if (line.length > 2048) continue;
    const match = entry.exec(line);
    if (!match) continue;
    const [, time, model, used, max, input, output, read, write] = match;
    const at = Date.parse(time);
    if (!Number.isFinite(at) || at <= (newest?.at ?? 0) || new Date(at).toISOString() !== time || at > Date.now()) continue;
    const counts = usageCounts({ inputTokens: +input, outputTokens: +output, cacheReadTokens: +read, cacheCreationTokens: +write });
    if (!counts?.total || counts.total !== +used || !Number.isSafeInteger(+max) || +max < counts.total) continue;
    // Copy the small label so a substring never keeps the log buffer alive.
    newest = { at, model: Buffer.from(model).toString(), input: +input, output: +output, cacheRead: +read, cacheWrite: +write };
  }
  return newest;
}

// Read only a bounded tail on change. Retain no log text, session identifiers or paths in the result.
export function cursorTokenRing(home: string) {
  const dir = join(home, "agent-host-daemon");
  const file = join(dir, "daemon.log");
  let stamp: string | undefined;
  let reading: CursorReading | undefined;
  return () => {
    try {
      if (!lstatSync(dir).isDirectory()) return;
      const st = lstatSync(file);
      if (!st.isFile() || st.nlink !== 1 || !st.size) return;
      const next = [st.dev, st.ino, st.size, st.mtimeMs, st.ctimeMs].join(":");
      if (stamp === next) return reading;
      const fd = openSync(file, "r");
      try {
        const opened = fstatSync(fd);
        if (opened.dev !== st.dev || opened.ino !== st.ino || opened.size !== st.size) return;
        const buffer = Buffer.alloc(Math.min(st.size, tailBytes));
        const start = st.size - buffer.length;
        if (readSync(fd, buffer, 0, buffer.length, start) !== buffer.length) return;
        const first = start ? buffer.indexOf(10) + 1 : 0;
        reading = start && !first ? undefined : latest(buffer.toString("utf8", first));
        stamp = next;
        return reading;
      } finally {
        closeSync(fd);
      }
    } catch {
      // Missing, busy or rotated logs do not affect transcript imports.
      return;
    }
  };
}
