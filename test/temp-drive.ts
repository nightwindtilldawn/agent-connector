// The engine names a folder by its identity only on a local NTFS drive, and asks PowerShell about each drive once. On
// a message's path that question has three seconds, which a cold PowerShell on a busy machine can miss; the folder then
// has no identity and a test fails for a reason it doesn't test.
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { diagnosticDirectoryId } from "../src/messaging/project-consent.ts";

/**
 * Asks about the temporary folder's drive first, the way the engine's own diagnostics do, with fifteen seconds to
 * answer. For `before` in a test file whose folders need an identity.
 */
export async function askAboutTempDrive() {
  await diagnosticDirectoryId(realpathSync.native(tmpdir()));
}
