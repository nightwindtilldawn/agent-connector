import type { Server } from "node:http";

/** Drain every native integration before propagating a shutdown failure, including a previously rejected stop. */
export async function drainEngineTasks(...closers: (() => Promise<void> | undefined)[]) {
  const outcomes = await Promise.allSettled(closers.map((close) => Promise.resolve().then(close)));
  const errors = outcomes.filter((result) => result.status === "rejected").map((result) => result.reason);
  if (errors.length) throw new AggregateError(errors, "Native task teardown failed.");
}

/** The app allows five seconds before killing an unresponsive engine. Stop accepting
 * requests and revoke immediately, then let healthy native processes and scratch drain. */
export function installEngineShutdown(server: Server, closeTasks: () => Promise<void> | undefined) {
  let stopping = false;
  async function stop(why: string) {
    if (stopping) return;
    stopping = true;
    console.log(`[engine] stopping: ${why}`);
    const deadline = setTimeout(() => {
      console.error("[engine] native task teardown did not finish before shutdown");
      process.exit(1);
    }, 4500);
    let exitCode = 0;
    try {
      const tasks = closeTasks();
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
      await Promise.all([tasks, closed]);
    } catch {
      console.error("[engine] task shutdown failed");
      exitCode = 1;
    } finally {
      clearTimeout(deadline);
      process.exit(exitCode);
    }
  }
  process.on("message", (message) => {
    if (typeof message === "object" && message !== null && "type" in message && message.type === "shutdown") stop("the app asked");
  });
  process.on("disconnect", () => stop("the app that started it is gone"));
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"] as const) process.on(signal, () => stop(signal));
}
