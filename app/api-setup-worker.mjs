// One private owner command per child. No prompt, model lookup, network or integration registration.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { providerSetup } from "../src/api-routes/accounts.ts";

process.once("message", (input) => {
  let settings,
    result = null;
  try {
    const root = join(process.env.LOCALAPPDATA, "AgentConnector-API-Setup");
    mkdirSync(root, { recursive: true });
    settings = providerSetup(root);
    const provider = process.argv[2];
    result = input === null ? settings.view(provider) : settings.change(provider, input);
  } catch {
    /* Never forward exceptions or key material. */
  } finally {
    settings?.close();
  }
  process.send(result, () => process.disconnect());
});
