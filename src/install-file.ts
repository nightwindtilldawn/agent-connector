// The installers publish generated modules and edit existing YAML, JSON and TOML. Keep the original text until
// a verified replacement is ready beside it. A read error other than absence must not become an empty config.
import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";

export function readInstallFile(file: string): string | null {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export function publishInstallFile(file: string, before: string | null, after: string | null) {
  if (before === after) return;
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    if (after !== null) {
      writeFileSync(temp, after, { mode: 0o600, flag: "wx", flush: true });
      if (readFileSync(temp, "utf8") !== after) throw new Error(`Could not verify the staged copy of ${file}.`);
    }
    if (readInstallFile(file) !== before) throw new Error(`${file} changed during the update. Check it and try again.`);
    if (after === null) rmSync(file);
    else renameSync(temp, file);
  } catch (error) {
    if (after !== null) {
      try {
        rmSync(temp, { force: true });
      } catch {} // Preserve the publication error.
    }
    throw error;
  }
}
