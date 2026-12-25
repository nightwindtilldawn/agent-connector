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

/** A session as the engine names it: "<agent>:<session id>". */
export const SESSION_KEY = /^[\w-]{1,40}:[\w-]{1,128}$/;

/**
 * Every other session the workbench knows that could be named beside those the engine places in the project now
 * (`placed`). That list can't be complete: an agent may list only its recent sessions. The engine decides when one is
 * named. A session working for another session is left out, known owner or not (a null parent is one whose owner is
 * unknown), because the engine never lets one take part; its key can still be entered.
 */
export const otherSessions = <S extends { key: string; parentKey?: string | null }>(sessions: readonly S[], placed: ReadonlySet<string>): S[] =>
  sessions.filter((s) => !placed.has(s.key) && s.parentKey === undefined && SESSION_KEY.test(s.key));

/** What the engine checks of a session it hasn't placed in the project itself. */
export const CHECKED_WHEN_NAMED =
  "its agent must list it now, its access must not be revoked, and it must be in this project. If it isn’t, nothing changes and you’re told why.";

/** What the owner is told when the running engine is older than this page. */
export const ROLES_NEED_RESTART = "Roles aren't available yet: this page is newer than the running Agent Connector. Restart Agent Connector to give roles.";
