// What the roles panel needs from the engine's board, apart from React so it can be tested (test/roles-view.test.ts).

/**
 * Whether the engine that answered knows designations. The page is read from disk and can be newer than the engine
 * still running: that engine's board has no roles and no designations, and the panel must not be drawn from it.
 */
export function rolesSupported(board: unknown): boolean {
  const b = board as { roles?: unknown; designations?: unknown } | null;
  return !!b && Array.isArray(b.roles) && Array.isArray(b.designations);
}

/**
 * The roles the owner can give a session in this project, of those the board lists. A role marked `team` is part of
 * Team: it is offered only where the board's `teamRoles` names it for the project, because the engine refuses it
 * anywhere else. Every other role is offered in every project, as before. Both role pickers read their roles here.
 */
export function rolesFor<R extends { id: string; team?: true }>(board: { roles: readonly R[]; teamRoles?: Record<string, string[]> }, project: string): R[] {
  const named = board.teamRoles && Object.hasOwn(board.teamRoles, project) ? board.teamRoles[project] : [];
  return board.roles.filter((role) => !role.team || named.includes(role.id));
}

/** What the owner is told when the running engine is older than this page. */
export const ROLES_NEED_RESTART = "Roles aren't available yet: this page is newer than the running Agent Connector. Restart Agent Connector to give roles.";
