// What the roles panel needs from the engine's board, apart from React so it can be tested (test/roles-view.test.ts).

/**
 * Whether the engine that answered knows designations. The page is read from disk and can be newer than the engine
 * still running: that engine's board has no roles and no designations, and the panel must not be drawn from it.
 */
export function rolesSupported(board: unknown): boolean {
  const b = board as { roles?: unknown; designations?: unknown } | null;
  return !!b && Array.isArray(b.roles) && Array.isArray(b.designations);
}

/** What the owner is told when the running engine is older than this page. */
export const ROLES_NEED_RESTART = "Roles aren't available yet: this page is newer than the running Agent Connector. Restart Agent Connector to give roles.";
