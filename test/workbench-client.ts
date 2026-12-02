// For tests that call the workbench API: a known workbench key to start the server with, and the request
// options that present it the way the desktop app does (docs/stage-7-design.md §7.11): a bearer derived from
// the key and the engine run (its pid and instance id). These tests run the server in this process, started with
// both: startServer({ ..., workbenchKey: WORKBENCH_KEY, instance: WORKBENCH_INSTANCE }).
import { createServer, type AddressInfo } from "node:net";
import { appBearer } from "../app/engine.mjs";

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
