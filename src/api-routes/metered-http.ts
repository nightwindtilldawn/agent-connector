import { createHash, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { BillingRequests, RequestReport } from "../billing-requests.ts";

// A single-use listener for a guarded turn. The provider adapter returns an already
// validated, priced operation. Only dispatch() can contact its fixed upstream.
export interface Operation {
  conversation?: object;
  allowFollowup?(): boolean;
  identity: string;
  ceiling: number;
  dispatch(report: RequestReport, response: ServerResponse): Promise<void>;
}
interface Turn {
  conversation?: Readonly<{ prompt: string; tools: boolean }>;
  singleRequest?: boolean;
  question?: string;
  requests: BillingRequests;
  task: string;
  current(): boolean;
  prepare(path: string, body: string): Operation;
}

// A loopback address alone is not an admission. Only a listener this
// process opened for the current guarded turn can authorize SDK startup.
const listeners = new Map<string, { url: string; question?: string; conversation?: object; current(): boolean }>();
const admitted = new WeakSet<object>();
export function gatewayConversation(url: string, key: string) {
  return gatewayCurrent(url, key) ? listeners.get(key)?.conversation : undefined;
}
export function gatewayQuestion(url: string, key: string, prompt: string) {
  return !!prompt && listeners.get(key)?.question === prompt && gatewayCurrent(url, key);
}
export function gatewayCurrent(url: string, key: string): boolean {
  const listener = listeners.get(key);
  return !!listener && listener.url === url && listener.current();
}

async function bodyOf(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 2_000_000) throw Error("Request too large.");
    chunks.push(chunk);
  }
  return new TextDecoder("utf8", { fatal: true }).decode(Buffer.concat(chunks));
}

export const attemptFor = (identity: string) => createHash("sha256").update(identity).digest("hex");

export async function meteredHttp(turn: Turn) {
  const conversation = turn.conversation;
  if (conversation) {
    if (turn.singleRequest || turn.question !== undefined || !Object.isFrozen(conversation) || admitted.has(conversation))
      throw Error("Conflicting gateway scope.");
    admitted.add(conversation);
  }
  const key = randomUUID();
  const active = new Set<Promise<void>>();
  let open = true;
  let failed = false;
  let authority = "";
  let sent = 0;
  let accepted = 0;
  let allowFollowup: (() => boolean) | undefined;
  const limit = turn.singleRequest ? 1 : conversation ? (conversation.tools ? 2 : 1) : Infinity;
  const current = () => open && !failed && turn.current();
  async function handle(req: IncomingMessage, res: ServerResponse) {
    if (req.headers.host !== authority || req.headers["x-api-key"] !== key || req.headers.origin || req.method !== "POST") {
      res.writeHead(403).end();
      return;
    }
    // A client may try to continue after max_tokens. Refuse locally before
    // reading the body or opening another hold. This is not a failure of
    // the first exchange, which must still supply its own complete receipt.
    if (accepted >= limit || (conversation && accepted && (accepted !== sent || !allowFollowup?.()))) {
      res.writeHead(400).end();
      return;
    }
    accepted++;
    try {
      if (!current() || req.headers["content-encoding"] || !req.headers["content-type"]?.startsWith("application/json")) throw Error();
      const op = turn.prepare(req.url ?? "", await bodyOf(req));
      if (op.conversation !== conversation) throw Error("Mismatched gateway scope.");
      // Match repeated deliveries within this turn, including a client reconnect.
      const attempt = attemptFor(op.identity);
      const result = await turn.requests.forward(
        { task: turn.task, attempt, identity: attempt, ceiling: op.ceiling },
        () => current() && !res.destroyed,
        (report) => op.dispatch(report, res),
      );
      if (result !== "sent") throw Error();
      allowFollowup = op.allowFollowup;
      sent++;
      res.end();
    } catch {
      failed = true;
      if (!res.headersSent) res.writeHead(400);
      res.end();
    }
  }
  const server = createServer({ requestTimeout: 10000, headersTimeout: 5000 }, (req, res) => {
    const job = handle(req, res);
    active.add(job);
    void job.finally(() => active.delete(job));
  });
  server.maxConnections = 8;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw Error("No gateway.");
  authority = "127.0.0.1:" + address.port;
  const url = "http://" + authority;
  listeners.set(key, { url, conversation, question: turn.singleRequest ? turn.question : undefined, current: () => server.listening && current() });
  return {
    url,
    key,
    sealedCount() {
      return !open && active.size === 0 ? sent : 0;
    },
    async close() {
      listeners.delete(key);
      open = false;
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
      await Promise.all([...active, closed]);
      return { sent, failed };
    },
  };
}
