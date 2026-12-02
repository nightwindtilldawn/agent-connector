// For tests that call the workbench API: a known workbench key to start the server with, and the request
// options that present it the way the desktop app does (docs/stage-7-design.md §7.11).
export const WORKBENCH_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef";

/** `init` with the workbench key as a bearer. */
export function wb(init: RequestInit = {}): RequestInit {
  return { ...init, headers: { ...(init.headers as Record<string, string> | undefined), authorization: `Bearer ${WORKBENCH_KEY}` } };
}
