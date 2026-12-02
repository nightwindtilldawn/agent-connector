// For tests that call the workbench API: a known workbench key to start the server with, and the request
// options that present it the way the desktop app does (docs/stage-7-design.md §7.11): a bearer derived from
// the key and the engine's pid. These tests run the server in this process.
import { appBearer } from "../app/engine.mjs";

export const WORKBENCH_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef";
export const APP_BEARER = `Bearer ${appBearer(WORKBENCH_KEY, process.pid)}`;

/** `init` with the app's bearer. */
export function wb(init: RequestInit = {}): RequestInit {
  return { ...init, headers: { ...(init.headers as Record<string, string> | undefined), authorization: APP_BEARER } };
}
