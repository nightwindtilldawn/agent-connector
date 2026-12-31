// A command that carries a plan out, or settles one that was cut short (`recover` for the plan), and is killed at one
// point of it, for the tests and experiments of src/deployment/. Without a point it goes to its end, and it says every
// point it passes to the program that started it.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { carryOut, recover } from "../src/deployment/carry.ts";
import { DeploymentHistory } from "../src/deployment/history.ts";
import { packagesOf, TestHost } from "./deployment-app.ts";

const [folder, dataDir, plan, point] = process.argv.slice(2) as [string, string, string, string?];
// This process is *meant* to die without finally. The test parent owns dataDir until
// after recovery and host shutdown. Keep scratch outside its checkpoints and work files.
const scratch = join(dataDir, "cut-temp");
mkdirSync(scratch, { recursive: true });
process.env.TEMP = process.env.TMP = process.env.TMPDIR = scratch;
const history = new DeploymentHistory(dataDir);
const carry = {
  ...{ dataDir, history, host: new TestHost(dataDir, folder), say: () => {}, settle: "node run.ts recover" },
  approve: async (p: { id: string; digest: string }) => ({ kind: "approved" as const, request: `cut-${p.id}`, digest: p.digest, at: Date.now() }),
  install: packagesOf,
  at: (here: string) => {
    if (here === point) process.kill(process.pid, "SIGKILL");
    process.send?.(here);
  },
};
await (plan === "recover" ? recover(carry) : carryOut(carry, plan));
history.close();
process.disconnect?.();
