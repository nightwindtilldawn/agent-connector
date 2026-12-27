// A command that carries a plan out and is killed at one point of it, for the tests and experiments of src/deployment/.
import { carryOut } from "../src/deployment/carry.ts";
import { DeploymentHistory } from "../src/deployment/history.ts";
import { TestHost } from "./deployment-app.ts";

const [folder, dataDir, plan, point] = process.argv.slice(2) as [string, string, string, string];
const history = new DeploymentHistory(dataDir);
await carryOut(
  {
    ...{ dataDir, history, host: new TestHost(dataDir, folder), say: () => {}, settle: "node run.ts recover" },
    approve: async (p) => ({ kind: "approved", request: `cut-${p.id}`, digest: p.digest, at: Date.now() }),
    install: async () => {},
    at: (here) => {
      if (here === point) process.kill(process.pid, "SIGKILL");
    },
  },
  plan,
);
history.close();
process.disconnect?.();
