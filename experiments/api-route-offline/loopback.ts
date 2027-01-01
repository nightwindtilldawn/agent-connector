// A private, one-request stand-in for the SDK's model endpoint. Only the
// generated sample for this attempt can enter. There is no upstream URL.
import { randomUUID } from "node:crypto";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { quoteSample, sendSample, type SampleRequest, type SampleTransport } from "../../src/api-routes/claude-agent.ts";
import type { BillingRequests, ReportResult } from "../../src/billing-requests.ts";
import type { PromptGateway } from "../../src/api-routes/gateway.ts";

const sample: SampleRequest = Object.freeze({ model: "sample", input: 100, maxOutput: 100 });
export const sampleCeiling = quoteSample("initial", sample)!.ceiling;

export async function loopbackRequest(ledger: BillingRequests, gateway: PromptGateway, attempt: string, transport: SampleTransport) {
  const host = "127.0.0.1";
  const token = "Bearer " + randomUUID();
  const body = JSON.stringify(sample);
  let consumed = false;
  const server = createServer({ maxHeaderSize: 4096 }, (req, res) => {
    const refuse = () => res.writeHead(403, { Connection: "close" }).end();
    if (
      consumed ||
      req.method !== "POST" ||
      req.url !== "/sample" ||
      req.headers.authorization !== token ||
      req.headers.origin ||
      req.headers["content-length"] !== String(body.length)
    ) {
      refuse();
      return;
    }
    let received = "";
    req.setEncoding("utf8");
    req.on("error", () => res.destroy());
    req.on("data", (chunk) => {
      received += chunk;
    });
    req.on("end", async () => {
      if (consumed || received !== body) {
        refuse();
        return;
      }
      consumed = true;
      const task = gateway.snapshot().id;
      try {
        const { identity, ceiling } = quoteSample(attempt, sample)!;
        const writes: Promise<ReportResult>[] = [];
        const sent = await ledger.forward({ task, attempt, identity, ceiling }, gateway.current, (report) => {
          // The scripted exchange has exactly one usage record per attempt. No provider receipt is synthesized.
          const result = sendSample(gateway, attempt, sample, transport, (cents, evidence, tokens) => {
            writes.push(report({ receipt: JSON.stringify([task, attempt]), cents, evidence, tokens }));
          });
          if (result !== "sent") throw Error("Sample dispatch refused.");
        });
        const results = await Promise.all(writes);
        const state = gateway.snapshot();
        const ok = sent === "sent" && !state.pending && !state.unreliable && (!state.stopped || state.atLimit) &&
          results.includes("counted") && results.every((r) => r === "counted" || r === "replay");
        if (!ok) {
          gateway.stop("Usage not confirmed.");
          ledger.stop(task);
        }
        res.writeHead(ok ? 204 : 409, { Connection: "close" }).end();
      } catch {
        gateway.stop("The ledger could not verify the request.");
        res.destroy();
      }
    });
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, host, () => resolve());
    });
    const { port } = server.address() as AddressInfo;
    return await new Promise<boolean>((resolve, reject) => {
      const client = request(
        {
          host,
          port,
          path: "/sample",
          method: "POST",
          agent: false,
          timeout: 3000,
          headers: { Authorization: token, "Content-Length": body.length, "Content-Type": "application/json" },
        },
        (res) => {
          res.on("error", reject);
          res.on("end", () => resolve(res.statusCode === 204));
          res.resume();
        },
      );
      client.on("timeout", () => client.destroy(Error("Sample timed out.")));
      client.on("error", reject);
      client.end(body);
    });
  } catch {
    gateway.stop("Sample connection failed.");
    return false;
  } finally {
    server.closeAllConnections();
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
