// Passive preparation only. No PATH selection, native login, release catalog,
// Registry observation, model request or launch of the candidate.
import { basename } from "node:path";
import { withWindowsImage } from "../../src/windows-check.ts";

export async function inspectGrok(candidate, inspect = withWindowsImage) {
  if (!/^[a-z]:\\/i.test(candidate) || basename(candidate).toLowerCase() !== "grok.exe") throw Error("Expected an absolute Windows Grok installation.");
  return inspect(candidate, async (image) => {
    if (!image.current()) throw Error("Changed installation.");
    const { version, publisher, product, sha256 } = image;
    return { version: version || null, publisher, product: product || null, sha256, qualified: false };
  });
}

if (import.meta.main) {
  try {
    const [candidate, ...rest] = process.argv.slice(2);
    if (rest.length) throw Error();
    console.log(JSON.stringify(await inspectGrok(candidate)));
  } catch {
    console.error("Grok installation could not be measured. No qualification or selection was made.");
    process.exitCode = 1;
  }
}
