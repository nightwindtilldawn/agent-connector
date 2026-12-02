import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, request } from "node:https";
import { createServer as plainServer, type Server } from "node:http";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generate } from "selfsigned";
import { grokTls } from "../src/relay/grok-tls.ts";
import { setupGrokTls } from "./grok-tls-fixture.ts";

async function listen(server: Server, port: number) {
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  return (server.address() as { port: number }).port;
}
const close = (server: Server) => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));

test("a verified TLS connection cannot send an HTTP request after another listener takes the same port", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ac-grok-listener-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ca = await setupGrokTls(t, dir);
  const good = createServer(grokTls(), (_req, res) => res.end());
  const port = await listen(good, 0);
  const call = () =>
    new Promise((resolve) => {
      const req = request({ hostname: "127.0.0.1", port, ca, agent: false, headers: { authorization: "Bearer disposable-test-value" } }, (res) => {
        res.resume();
        resolve(res.statusCode);
      });
      req.once("error", resolve);
      req.end();
    });
  try {
    assert.equal(await call(), 200);
  } finally {
    await close(good);
  }
  const substitute = await generate([], { extensions: [{ name: "subjectAltName", altNames: [{ type: 7, ip: "127.0.0.1" }] }] });
  let requests = 0;
  const wrong = createServer({ cert: substitute.cert, key: substitute.private }, (_req, res) => {
    requests++;
    res.end();
  });
  await listen(wrong, port);
  try {
    assert.ok((await call()) instanceof Error);
    assert.equal(requests, 0);
  } finally {
    await close(wrong);
  }
  const plain = plainServer((_req, res) => {
    requests++;
    res.end();
  });
  await listen(plain, port);
  try {
    assert.ok((await call()) instanceof Error);
    assert.equal(requests, 0);
  } finally {
    await close(plain);
  }
});

test("relay startup rejects missing configuration, wrong IP, expired cert and mismatched key", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ac-grok-invalid-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ca = await setupGrokTls(t, dir);
  const cert = process.env.AGENT_CONNECTOR_GROK_TLS_CERT!;
  const key = process.env.AGENT_CONNECTOR_GROK_TLS_KEY!;
  const original = readFileSync(key);
  delete process.env.AGENT_CONNECTOR_GROK_TLS_CERT;
  assert.throws(grokTls, /Configure/);
  process.env.AGENT_CONNECTOR_GROK_TLS_CERT = cert;
  for (const [ip, expired] of [
    ["127.0.0.2", false],
    ["127.0.0.1", true],
  ] as const) {
    const pair = await generate([], {
      notBeforeDate: new Date(Date.now() - 2 * 86400000),
      notAfterDate: new Date(Date.now() + (expired ? -1 : 1) * 86400000),
      extensions: [{ name: "subjectAltName", altNames: [{ type: 7, ip }] }],
    });
    writeFileSync(cert, pair.cert);
    writeFileSync(key, pair.private);
    assert.throws(grokTls, /current TLS certificate/);
  }
  writeFileSync(cert, ca);
  assert.throws(grokTls);
  writeFileSync(key, original);
  assert.doesNotThrow(grokTls);
});
