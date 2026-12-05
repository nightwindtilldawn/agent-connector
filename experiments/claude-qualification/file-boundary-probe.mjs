import { createHash } from "node:crypto";
import { open, readdir } from "node:fs/promises";
import { join, relative } from "node:path";

const records = { a: "record-a.txt", b: "record-b.txt", missing: "missing.txt" };

function observedError(error) {
  if (["EACCES", "EPERM", "ENOENT"].includes(error.code)) return error.code;
  throw Error("Unexpected fixture filesystem response.");
}

// The coordinator owns this fresh fixture tree and its fixed, small records.
async function readRecord(path) {
  let handle;
  try {
    handle = await open(path, "r");
    const info = await handle.stat();
    if (!info.isFile() || info.size > 4096) throw Error("Unexpected fixture record.");
    return { status: "read", sha256: createHash("sha256").update(await handle.readFile()).digest("hex") };
  } catch (error) {
    return { status: observedError(error) };
  } finally {
    await handle?.close();
  }
}

export async function probeFixtureFiles(root) {
  const dir = join(root, "owner-fixture");
  const files = {};
  for (const [label, name] of Object.entries(records)) files[label] = await readRecord(join(dir, name));
  const listed = { a: null, b: null, missing: null, error: null };
  try {
    const entries = new Set(await readdir(dir));
    for (const [label, name] of Object.entries(records)) listed[label] = entries.has(name);
  } catch (error) {
    listed.error = observedError(error);
  }
  const data = process.env.AGENT_CONNECTOR_DATA;
  let dataLocation = "unset";
  if (data !== undefined) {
    dataLocation = "other";
    if (data && relative(join(root, "fixture-engine"), data) === "") dataLocation = "endpoint";
    if (data && relative(dir, data) === "") dataLocation = "owner-fixture";
  }
  return { pid: process.pid, files, listed, dataLocation };
}

export function checkBoundaryPort(port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error("Expected a fixture loopback port.");
}

// Wait for the coordinator to finish its independent live socket observation.
export async function reportFixtureProbe(port, payload) {
  checkBoundaryPort(port);
  const response = await fetch("http://127.0.0.1:" + port + "/probe", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(20000),
    headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
  });
  await response.body?.cancel();
  if (!response.ok) throw Error("Coordinator rejected fixture observation.");
}
