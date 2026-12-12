// Owner requests to the preview engine. One command: node owner.mjs stale-save
// It saves a newer version of the storefront guidelines, for checking an editor that holds unsaved text.
// owner() is also exported for use from another script.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
const here = fileURLToPath(new URL(".", import.meta.url));
const { data, repo } = JSON.parse(readFileSync(join(here, "state.json"), "utf8"));
const { appBearer, readServerFile } = await import(pathToFileURL(join(repo, "app/engine.mjs")).href);
export async function owner(path, body) {
  const bearer = appBearer(readFileSync(join(data, "workbench-key"), "utf8").trim(), readServerFile(data));
  const r = await fetch("http://127.0.0.1:4391" + path, { method: body ? "POST" : "GET", headers: { authorization: "Bearer " + bearer, "content-type": "application/json" }, body: body && JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => null) };
}
if (process.argv[2] === "stale-save") {
  const list = (await owner("/api/v1/working-state/guidelines")).body.projects;
  const p = list.find((x) => x.project.endsWith("storefront"));
  const cur = (await owner("/api/v1/working-state/guidelines?project=" + encodeURIComponent(p.project))).body.current;
  const r = await owner("/api/v1/working-state/guidelines", { project: p.project, text: cur.text + "\nKeep each pull request to one task.", expectedVersion: cur.version });
  console.log(r.status, r.body?.result?.version);
}
