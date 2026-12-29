// The owner's side of development coordination and of deployments: what the page reads, and the few things it can do.
// Everything here has passed the workbench's own check already. `desktop`: the request came from the desktop app. A
// browser's sign-in comes from a command an agent could run, so what gives a command or an approval needs the app.
import type { DeploymentsPage } from "../deployment/page.ts";
import type { Projects } from "../messaging/projects.ts";
import type { Development } from "./development.ts";
import { DevelopmentError } from "./settings.ts";

export interface DevelopmentApi {
  development?: Development;
  deployments?: DeploymentsPage;
  projects?: Pick<Projects, "contactPlacement">;
}
interface Asked {
  method: string;
  path: string;
  query: URLSearchParams;
  body(): Promise<Record<string, unknown> | null | undefined>;
  desktop: boolean;
}
type Answer = { status: number; body: unknown; changed?: boolean };

const IN_THE_APP = { status: 403, body: { error: "Do this in the Agent Connector desktop app." } };
const said = (error: unknown): Answer => ({ status: 409, body: { error: (error as Error).message } });

/** Null: not one of these routes, or the part it needs isn't there. */
export async function developmentApi({ development, deployments, projects }: DevelopmentApi, asked: Asked): Promise<Answer | null> {
  const { method, path, query, desktop } = asked;
  const at = (m: string, p: string) => method === m && path === `/api/v1/${p}`;

  if (development) {
    if (at("GET", "development")) {
      const project = query.get("project");
      return { status: 200, body: project ? { ...development.view(project), canChange: desktop } : { projects: development.summaries() } };
    }
    if (at("POST", "development/settings")) {
      if (!desktop) return IN_THE_APP;
      const { project, settings, revision } = (await asked.body()) ?? {};
      // The project as sessions are placed in it, and one with a repository: nothing else has branches.
      const place = typeof project === "string" ? projects?.contactPlacement(project)?.project : null;
      if (!place || place.id !== project || place.kind !== "git") return { status: 409, body: { error: "This is for a project with a Git repository." } };
      return answered(() => development.projects.save(project, settings, revision));
    }
    if (at("POST", "development/integrations")) {
      const { action, project, branches = null } = (await asked.body()) ?? {};
      if (typeof project !== "string") return { status: 400, body: { error: "Name the project." } };
      if (action === "stop") return { status: 200, body: { stopped: development.integrations.stop(project) }, changed: true };
      if (action !== "start") return { status: 400, body: { error: "Unsupported action." } };
      return answered(() => development.integrations.start(project, branches));
    }
    if (at("POST", "development/resolutions")) {
      const { id, approve, commit } = (await asked.body()) ?? {};
      if (typeof approve !== "boolean") return { status: 400, body: { error: "Unsupported action." } };
      if (approve && !desktop) return IN_THE_APP;
      return answered(() => development.integrations.decide(id, approve, commit));
    }
  }

  if (deployments) {
    if (at("GET", "deployments")) {
      const view = deployments.view();
      // The project this installation is a checkout of: its page shows them.
      return { status: 200, body: { ...view, project: projects?.contactPlacement(view.folder)?.project?.id ?? null, canChange: desktop } };
    }
    if (at("GET", "deployments/plans")) {
      const plan = deployments.plan(query.get("plan") ?? "");
      return plan ? { status: 200, body: plan } : { status: 404, body: { error: "There is no such plan on record." } };
    }
    if (at("POST", "deployments/plans")) {
      if (!desktop) return IN_THE_APP;
      const { to, back, data } = (await asked.body()) ?? {};
      try {
        if (typeof to === "string") return { status: 200, body: await deployments.prepare({ to }, { kind: "owner" }), changed: true };
        if (typeof back === "string") return { status: 200, body: await deployments.prepare({ back, data: data === true }, { kind: "owner" }), changed: true };
        return { status: 400, body: { error: "Name a version, or a deployment to go back from." } };
      } catch (error) {
        return said(error);
      }
    }
    if (at("POST", "deployments/statements")) {
      if (!desktop) return IN_THE_APP;
      const { deployment, by, words } = (await asked.body()) ?? {};
      try {
        deployments.state(deployment, by, words);
        return { status: 200, body: { ok: true }, changed: true };
      } catch (error) {
        return said(error);
      }
    }
  }
  return null;
}

async function answered(run: () => unknown): Promise<Answer> {
  try {
    return { status: 200, body: { ok: true, result: await run() }, changed: true };
  } catch (error) {
    if (error instanceof DevelopmentError) return { status: 409, body: { error: error.message, code: error.code } };
    throw error;
  }
}
