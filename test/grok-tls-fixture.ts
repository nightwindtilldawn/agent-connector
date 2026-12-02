import { generate } from "selfsigned";
import type { TestContext } from "node:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

export async function setupGrokTls(t: TestContext, dir: string) {
  const pem = await generate([{ name: "commonName", value: "loopback test" }], {
    extensions: [{ name: "subjectAltName", altNames: [{ type: 7, ip: "127.0.0.1" }] }],
  });
  for (const [name, value] of [
    ["AGENT_CONNECTOR_GROK_TLS_CERT", pem.cert],
    ["AGENT_CONNECTOR_GROK_TLS_KEY", pem.private],
  ]) {
    const old = process.env[name];
    t.after(() => {
      if (old === undefined) delete process.env[name];
      else process.env[name] = old;
    });
    const path = join(dir, name);
    writeFileSync(path, value, { mode: 0o600 });
    process.env[name] = path;
  }
  return pem.cert;
}
