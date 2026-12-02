import { readFileSync } from "node:fs";
import { X509Certificate } from "node:crypto";
import { createSecureContext } from "node:tls";

export function grokTls() {
  const certificate = process.env.AGENT_CONNECTOR_GROK_TLS_CERT;
  const privateKey = process.env.AGENT_CONNECTOR_GROK_TLS_KEY;
  if (!certificate || !privateKey) throw Error("Configure the Grok relay TLS certificate and private key before installing.");
  const options = { cert: readFileSync(certificate), key: readFileSync(privateKey), minVersion: "TLSv1.2" as const };
  const leaf = new X509Certificate(options.cert);
  if (!leaf.checkIP("127.0.0.1") || Date.parse(leaf.validFrom) > Date.now() || Date.parse(leaf.validTo) <= Date.now())
    throw Error("The Grok relay requires a current TLS certificate valid for 127.0.0.1.");
  createSecureContext(options);
  return options;
}
