import { fork, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { fileURLToPath } from "node:url";
import { grokKeyFile } from "../messaging/integrations/grok.ts";
import { readSecret } from "../secret-file.ts";

export function superviseRelay(dir: string, port: number) {
  const events = new EventEmitter();
  let child: ChildProcess | undefined;
  let retryAt = 0;
  let delay = 1000;
  function reconcile() {
    if (!readSecret(grokKeyFile(dir))) {
      child?.kill();
      return;
    }
    if (child || Date.now() < retryAt) return;
    const worker = fork(fileURLToPath(new URL("./grok-http.ts", import.meta.url)), [], {
      env: { ...process.env, AGENT_CONNECTOR_DATA: dir, AGENT_CONNECTOR_RELAY_PORT: String(port) },
      execArgv: [],
      silent: true,
      windowsHide: true,
    });
    child = worker;
    worker.stdout?.resume();
    worker.stderr?.pipe(process.stderr, { end: false });
    worker.on("message", (message) => {
      if (message === "ready") {
        delay = 1000;
        events.emit("ready", worker.pid);
      }
    });
    worker.on("error", (err) => console.error("[relay]", err.message));
    worker.once("close", () => {
      child = undefined;
      retryAt = Date.now() + delay;
      delay = Math.min(delay * 2, 30000);
    });
  }
  const timer = setInterval(reconcile, 1000).unref();
  reconcile();
  return {
    events,
    stop() {
      clearInterval(timer);
      child?.kill();
    },
  };
}
