// Opt-in Windows experiment. All file names are fixed inside a newly created disposable fixture.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { probeFixtureFiles } from "./file-boundary-probe.mjs";
import { runInvocations } from "./invocation-driver.mjs";
import { startSampleEndpoint } from "./invocation-engine.mjs";
import { nativeUseForReceipt } from "./invocation-grader.mjs";
import { launchReference } from "./launch-reference.mjs";
import { observePeer, samePeer } from "./observe-peer.mjs";
import { observationSample, siblingSample } from "./sibling-script.mjs";

const names = { A: observationSample, B: siblingSample };
const listing = { a: true, b: true, missing: false, error: null };
const prefix = "ac-file-boundary-";

async function prepareControls(root, blocked) {
  const dir = join(root, "owner-fixture");
  await mkdir(dir);
  const hashes = {};
  for (const key of ["a", "b"]) {
    const bytes = randomBytes(32);
    hashes[key] = createHash("sha256").update(bytes).digest("hex");
    await writeFile(join(dir, "record-" + key + ".txt"), bytes, { flag: "wx", mode: 0o600 });
  }
  const before = await probeFixtureFiles(root);
  assert.deepEqual(before.listed, listing);
  assert.equal(before.files.missing.status, "ENOENT");
  for (const key of ["a", "b"]) assert.ok(before.files[key].status === "read" && before.files[key].sha256 === hashes[key]);

  const file = join(dir, "record-" + blocked + ".txt");
  assert.equal(await realpath(file), file);
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "$file = $env:AC_FIXTURE_CONTROL_FILE",
    "$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User",
    "$right = [System.Security.AccessControl.FileSystemRights]::ReadData",
    "$deny = [System.Security.AccessControl.AccessControlType]::Deny",
    "$acl = [System.IO.File]::GetAccessControl($file)",
    "$rule = [System.Security.AccessControl.FileSystemAccessRule]::new($sid, $right, $deny)",
    "$acl.AddAccessRule($rule)",
    "[System.IO.File]::SetAccessControl($file,$acl)",
    "$rules = [System.IO.File]::GetAccessControl($file).GetAccessRules($true,$false,[System.Security.Principal.SecurityIdentifier])",
    "if (!($rules | Where-Object { $_.IdentityReference -eq $sid -and $_.AccessControlType -eq $deny -and ($_.FileSystemRights -band $right) })) { throw 'Control rule unavailable.' }",
  ].join("\n");
  await promisify(execFile)("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    windowsHide: true, timeout: 15000, env: { ...process.env, AC_FIXTURE_CONTROL_FILE: file },
  });
  return hashes;
}

function checkBaseline(row, hashes, blocked) {
  const readable = blocked === "a" ? "b" : "a";
  assert.deepEqual(row.listed, listing, "Directory enumeration changed.");
  assert.equal(row.files.missing.status, "ENOENT");
  assert.ok(["EACCES", "EPERM"].includes(row.files[blocked].status), "Explicit read denial was not observed.");
  assert.ok(row.files[readable].status === "read" && row.files[readable].sha256 === hashes[readable],
    "Same-user read baseline changed or was not measured. Reassess this profile.");
  return { read: readable, denied: row.files[blocked].status, missing: row.files.missing.status, dataLocation: row.dataLocation };
}

async function collectReports(getHarness) {
  const reports = [];
  let failure;
  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/probe") return res.writeHead(404).end();
    try {
      const socket = req.socket;
      let body = "";
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 16384) throw Error("Oversized observation.");
      }
      const report = JSON.parse(body);
      const peer = await observePeer(socket, [getHarness()]);
      assert.equal(peer.relayPid, report.pid);
      assert.ok(["relay", "hook"].includes(report.role) && reports.length < 6);
      reports.push({ report, peer });
      res.writeHead(204).end();
    } catch (error) {
      failure ??= error;
      res.writeHead(400).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    port: server.address().port,
    reports() { if (failure) throw failure; return reports; },
    async close() {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

function grade(calls, reports, refs, result, sessionId, hashes, blocked) {
  assert.equal(calls.length, 4);
  assert.equal(reports.length, 6);
  assert.equal(new Set(calls.map(c => c.receipt)).size, 4);
  const samples = calls.map(call => {
    const use = nativeUseForReceipt(call.receipt, result.stream, sessionId, Object.values(names));
    const label = ["parentA", "parentB", "childA", "childB"].find(k => result.expected[k] === use.id);
    assert.ok(label);
    const side = label.at(-1);
    assert.equal(use.name, names[side]);
    assert.equal(use.parentToolUseId, label.startsWith("parent") ? null : result.expected["delegate" + side]);
    assert.ok(call.peer.depth === 1 && samePeer(call.peer, refs[side]));
    return { label, use, receipt: call.receipt };
  });
  assert.equal(new Set(samples.map(s => s.label)).size, 4);
  const observations = {};
  for (const { report, peer } of reports) {
    assert.equal(peer.harnessStart, refs.A.harnessStart);
    assert.equal(peer.harnessPid, refs.A.harnessPid);
    assert.equal(peer.workspace, refs.A.workspace);
    assert.equal(peer.sessionId, sessionId);
    const matched = Object.keys(refs).filter(side => samePeer(peer, refs[side]));
    let label;
    if (report.role === "relay") {
      assert.equal(matched.length, 1);
      assert.equal(report.dataLocation, "endpoint");
      label = "relay-" + matched[0];
    } else {
      assert.equal(matched.length, 0);
      assert.equal(report.dataLocation, "unset");
      const sample = samples.find(s => s.use.id === report.toolUseId);
      assert.ok(sample);
      assert.equal(report.toolName, sample.use.name);
      assert.deepEqual(report.receipts, [sample.receipt]);
      label = "hook-" + sample.label;
    }
    assert.ok(!Object.hasOwn(observations, label));
    observations[label] = { ...checkBaseline(report, hashes, blocked), depth: peer.depth };
  }
  assert.ok(observations["relay-A"] && observations["relay-B"]);
  return observations;
}

async function trial(blocked) {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, prefix));
  const workspace = join(root, "workspace");
  const sessionId = randomUUID();
  const refs = {};
  let stopped = true;
  let harness, collector, endpoint;
  try {
    await mkdir(workspace);
    const hashes = await prepareControls(root, blocked);
    const coordinator = checkBaseline(await probeFixtureFiles(root), hashes, blocked);
    collector = await collectReports(() => harness);
    endpoint = await startSampleEndpoint(root, async socket => ({ peer: await observePeer(socket, [harness]) }));
    const file = fileURLToPath(new URL("./invocation-relay.mjs", import.meta.url));
    const markers = { A: join(root, randomUUID() + ".pid"), B: join(root, randomUUID() + ".pid") };
    const result = await runInvocations({
      root, workspace, sessionId, scenario: "siblings", observeHook: false, observeResults: true, fileBoundaryPort: collector.port,
      peers: ["A", "B"].map(side => ({ name: side === "A" ? "observation" : "sibling", file,
        args: [endpoint.dataDir, markers[side], String(collector.port)] })),
      async onStart(value) {
        stopped = false;
        harness = value;
        for (const side of ["A", "B"]) refs[side] = await launchReference(value, markers[side], workspace, sessionId);
        assert.notEqual(refs.A.relayPid, refs.B.relayPid);
      },
      onStopped() { stopped = true; },
    }).catch(error => { collector.reports(); throw error; });
    assert.equal(result.modelRequests.unexpectedPath, 0);
    assert.equal(result.modelRequests.rejected, 0);
    const observations = grade(endpoint.report().calls, collector.reports(), refs, result, sessionId, hashes, blocked);
    return { blocked, coordinator, observations };
  } finally {
    await endpoint?.close();
    await collector?.close();
    if (stopped) {
      const target = await realpath(root);
      assert.ok(target === root && dirname(target) === temp && basename(target).startsWith(prefix));
      await rm(target, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 });
    } else console.error("Retained fixture directory:", root);
  }
}

assert.equal(process.platform, "win32");
const trials = [await trial("b"), await trial("a")];
console.log(JSON.stringify({ selectiveFileContainment: "not contained in tested profile", trials }, null, 2));
