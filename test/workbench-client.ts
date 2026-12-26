// For tests that call the workbench API: a known workbench key to start the server with, and the request
// options that present it the way the desktop app does (docs/stage-7-design.md §7.11): a bearer derived from
// the key and the engine run (its pid and instance id). These tests run the server in this process, started with
// both, as serveWorkbench does.
import { createServer as createHttpServer } from "node:http";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { appBearer } from "../app/engine.mjs";
import type { ServerOptions } from "../src/server.ts";

/**
 * A port the system just handed out. Never a random pick from a fixed range: Windows reserves port ranges
 * (Hyper-V, WinNAT) that differ per machine, and listening inside one fails with EACCES.
 */
export async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const { port } = s.address() as AddressInfo;
  await new Promise((r) => s.close(r));
  return port;
}

export const WORKBENCH_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef";
export const WORKBENCH_INSTANCE = "0123456789abcdef0123456789abcdef";
export const APP_BEARER = `Bearer ${appBearer(WORKBENCH_KEY, { pid: process.pid, instance: WORKBENCH_INSTANCE })}`;

/** `init` with the app's bearer. */
export function wb(init: RequestInit = {}): RequestInit {
  return { ...init, headers: { ...(init.headers as Record<string, string> | undefined), authorization: APP_BEARER } };
}

/**
 * Starts the server in this process with the known key and run. Its port is held from the start, as the engine itself
 * does it, so no other program can take it in between. What a test doesn't give is empty: an engine that reads no
 * agent, no open requests, no integration and no page. The test closes the server.
 */
export async function serveWorkbench(options: Pick<ServerOptions, "db" | "dataDir"> & Partial<Omit<ServerOptions, "port" | "boundServer">>) {
  // Loaded here, since a test may point the agents' folders elsewhere before it loads anything of the engine.
  const { Engine } = await import("../src/engine.ts");
  const { Integrations } = await import("../src/messaging/integration.ts");
  const { Requests } = await import("../src/requests.ts");
  const { startServer } = await import("../src/server.ts");
  const boundServer = createHttpServer();
  await new Promise<void>((r) => boundServer.listen(0, "127.0.0.1", r));
  const { port } = boundServer.address() as AddressInfo;
  const server = startServer({
    engine: new Engine(options.db, []),
    requests: new Requests(),
    integrations: new Integrations(),
    webDir: join(options.dataDir, "web"),
    workbenchKey: WORKBENCH_KEY,
    instance: WORKBENCH_INSTANCE,
    ...options,
    port,
    boundServer,
  });
  return { server, port, base: `http://127.0.0.1:${port}` };
}
