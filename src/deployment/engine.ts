// The engine's side of the deployment history (ADR 0010, decision 8): each start says which version runs, from which
// folder. A version nobody recorded as deployed is recorded then, as moved from outside and by nobody known. It never
// stands in the engine's way: a history that can't be read or written costs the record of this run, and nothing else.
import { DeploymentHistory } from "./history.ts";
import { Installation } from "./installation.ts";

/** How often a run says that it still runs. An outage nobody recorded is known to about this. */
export const SEEN_MS = 60_000;

export interface RecordedRun {
  /** For reading it, as the page does. Null: it can't be read, and why. */
  history: DeploymentHistory | null;
  trouble: string | null;
  /** Once more: this version still runs. */
  seen(): void;
  /** The engine ends in good order. */
  stopped(): void;
}

export async function recordRun(dataDir: string, folder: string, clock: () => number = Date.now): Promise<RecordedRun> {
  let history: DeploymentHistory | null = null;
  try {
    history = new DeploymentHistory(dataDir, clock);
    const { changed, movedAt, ...version } = await new Installation(folder).now();
    const { run, outside } = history.started({ pid: process.pid, folder, version, changed, movedAt });
    if (outside?.kind === "outside") console.log(`[deployment] ${outside.id}: this version was put here from outside Agent Connector's own command.`);
    const told = history;
    // A moment later it may not be writable any more. That is said once, by the page: the record just ends there.
    const quietly = (write: () => void) => {
      try {
        write();
      } catch {}
    };
    return { history, trouble: null, seen: () => quietly(() => told.seen(run)), stopped: () => quietly(() => told.stopped(run)) };
  } catch (error) {
    const trouble = (error as Error).message;
    console.error(`[deployment] this start isn't in the history: ${trouble}`);
    return { history, trouble, seen: () => {}, stopped: () => {} };
  }
}
