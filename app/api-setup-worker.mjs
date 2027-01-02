// One private owner command per child. No prompt, model lookup, network or integration registration.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { readSpending } from "../src/api-routes/spending.ts";
import { providerSetup } from "../src/api-routes/accounts.ts";
import { usageKeySetup } from "../src/api-routes/usage-key.ts";
import { CLOUD_USAGE_SOURCES } from "../src/agents/cloud-usage-sources.ts";

process.once("message", (input) => {
  const [what, id] = process.argv.slice(2);
  let settings,
    result = null;
  try {
    if (what === "summary" && input === null) {
      result = readSpending(process.env.LOCALAPPDATA);
    } else if (what === "usage-key") {
      // Kept with the engine's data, apart from every key that can pay for a request.
      settings = usageKeySetup(
        CLOUD_USAGE_SOURCES.find((s) => s.id === id),
        process.env.AGENT_CONNECTOR_DATA,
      );
      result = input === null ? settings.view() : settings.change(input);
    } else {
      const root = join(process.env.LOCALAPPDATA, "AgentConnector-API-Setup");
      mkdirSync(root, { recursive: true });
      settings = providerSetup(root);
      result = input === null ? settings.view(what) : settings.change(what, input);
    }
  } catch {
    /* Never forward exceptions or key material. */
  } finally {
    settings?.close();
  }
  process.send(result, () => process.disconnect());
});
