// A1 engine adapter. Use only with the authenticated server-side grant and
// transport context. No HTTP request field can select the session or project.
import { supportedInitiativeMode } from "./api-types.ts";
import { validIntegrationId } from "./agents/types.ts";
import type { DiscoveryAdmission, Recipient } from "./initiative-discovery.ts";
import type { AgentAccess } from "./messaging/access.ts";
import type { Grant, Grants } from "./messaging/grants.ts";
import { type CallContext, type Integrations, toolAllowed } from "./messaging/integration.ts";
import { meetsTrust, sessionKey } from "./messaging/principal.ts";
import { directoryId } from "./messaging/project-consent.ts";
import type { Projects } from "./messaging/projects.ts";

type Policy = Pick<DiscoveryAdmission, "mode" | "policy" | "schema" | "publication">;
interface Checks {
  registry: Pick<Integrations, "get">;
  grants: Pick<Grants, "active">;
  access: Pick<AgentAccess, "check">;
  projects: Pick<Projects, "placeUncached" | "contactProject" | "registered" | "commonDirectory">;
  // Engine-only gates. The policy store must compare the full incarnation.
  // Owner store bumps this durable root generation on registration changes,
  // including a folder registration shadowing an automatically detected Git root.
  revision: () => number;
  generation: (root: string) => number | null;
  policy: (recipient: Recipient) => Policy | null;
  participation: (root: string) => DiscoveryAdmission["participation"];
  standing: (session: string) => { kind: "top" | "subordinate" | "unknown"; reviewerOnly: boolean; version: string } | null;
  permitted: (grant: Grant) => boolean;
}

function projectAt(projects: Checks["projects"], folder: string | null) {
  if (!folder) return null;
  const project = projects.contactProject(folder);
  const placed = projects.placeUncached(folder)?.project;
  if (!project || !placed || project.id !== placed.id || project.kind !== placed.kind) return null;
  return project;
}

export async function admitDiscovery(checks: Checks, grant: Grant, context: CallContext): Promise<DiscoveryAdmission | null> {
  try {
    const integration = checks.registry.get(grant.integration);
    const identity = integration?.identity;
    const provider = integration?.billing?.provider;
    const bound = grant.principal;
    const live = () =>
      checks.grants.active(grant) &&
      context.connection?.destroyed !== true &&
      integration === checks.registry.get(grant.integration) &&
      integration?.billing?.provider === provider &&
      toolAllowed(integration, "discover_initiative") &&
      toolAllowed(checks.registry.get(bound.agent), "discover_initiative") &&
      checks.access.check(bound, grant.integration).ok === true &&
      checks.permitted(grant) === true;
    if (
      !integration ||
      !identity ||
      !validIntegrationId(provider) ||
      !integration.sessions ||
      context.integration !== grant.integration ||
      integration.id !== grant.integration ||
      !grant.anchor ||
      identity.grantContextKey(context) !== grant.contextKey ||
      !meetsTrust(bound.trust, "corroborated") ||
      !live()
    )
      return null;

    const resolved = await identity.resolve(context);
    if (!resolved.ok) return null;
    const current = resolved.principal;
    if (current.agent !== bound.agent || current.sessionId !== bound.sessionId || !meetsTrust(current.trust, "corroborated")) return null;
    const listing = await integration.sessions.eligibility(bound.sessionId);
    if (!listing.ok || listing.session.agent !== bound.agent || listing.session.sessionId !== bound.sessionId) return null;
    if ((await identity.stillMatches(bound, grant.anchor, context)) !== true || !live()) return null;
    const session = sessionKey(bound);
    const standing = checks.standing(session);
    if (standing?.kind !== "top" || standing.reviewerOnly !== false || !standing.version) return null;

    const projects = checks.projects;
    const project = projectAt(projects, bound.workspace);
    if (!project) return null;
    for (const folder of [current.workspace, listing.session.workspace]) {
      const here = projectAt(projects, folder);
      if (!here || here.id !== project.id || here.kind !== project.kind) return null;
    }
    const root = project.id;
    const participation = checks.participation(root);
    if (participation !== "allow" && participation !== "ask") return null;
    // Only use prequalified volumes. No synchronous volume probe on the tool path.
    const directory = directoryId(root, false);
    if (!directory) return null;
    const metadata = project.kind === "git" ? projects.commonDirectory(root) : null;
    const git = metadata && directoryId(metadata, false);
    const registeredAt = project.kind === "folder" ? projects.registered().find((r) => r.root === root)?.createdAt : null;
    if ((project.kind === "git" && !git) || (project.kind === "folder" && !Number.isSafeInteger(registeredAt))) return null;
    const generation = checks.generation(root);
    if (!generation || !Number.isSafeInteger(generation) || generation < 1) return null;
    const incarnation = JSON.stringify([root, project.kind, generation, registeredAt, directory, metadata, git]);
    const recipient = { session, integration: grant.integration, provider, incarnation };
    const policy = checks.policy({ ...recipient });
    if (policy?.schema !== "initiative/1" || !supportedInitiativeMode(policy.mode) || !live()) return null;
    return { ...policy, ...recipient, observed: checks.revision(), standing: standing.version, eligible: true, current, participation };
  } catch {
    return null;
  }
}
