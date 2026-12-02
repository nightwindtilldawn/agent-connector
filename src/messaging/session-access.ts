import { createHash } from "node:crypto";
import { mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

// Explicit user denials survive grant expiry, engine restarts and relay rebinding.
function marker(dir: string, session: string) {
  return join(dir, "revoked-sessions", createHash("sha256").update(session).digest("hex"));
}
export function sessionAllowed(dir: string, session: string) {
  try {
    return !statSync(marker(dir, session), { throwIfNoEntry: false });
  } catch {
    return false;
  }
}
export function setSessionAllowed(dir: string, session: string, allow: boolean) {
  const file = marker(dir, session);
  if (allow) {
    rmSync(file, { force: true });
    return;
  }
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, "revoked\n", { mode: 0o600 });
}
