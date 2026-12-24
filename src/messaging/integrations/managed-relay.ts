// Connector's own MCP relay, started by a client process the engine owns.
import { randomBytes, timingSafeEqual } from "node:crypto";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { resolve } from "node:path";
import type { CallContext, IdentityResolver, SessionInfo } from "../integration.ts";
import { ancestry, connectionOwnerAsync, processTableAsync } from "../process-tree.ts";

/** Each managed child receives only its relay's launch nonce. The engine separately checks the calling process. */
export function managedRelay(
  child: ChildProcessWithoutNullStreams,
  dataDir: string,
  session: SessionInfo,
  live: () => boolean,
  client: Readonly<{ name: string; launchEnv: string; evidence: string }>,
) {
  const secret = randomBytes(24);
  const available = () => live() && !!child.pid && child.exitCode === null && child.signalCode === null;
  async function caller(c: CallContext) {
    const socket = c.connection;
    if (
      !available() ||
      c.integration !== session.agent ||
      !socket ||
      socket.destroyed ||
      !c.envSessionId ||
      !/^[a-f0-9]{48}$/.test(c.envSessionId) ||
      !timingSafeEqual(Buffer.from(c.envSessionId, "hex"), secret)
    )
      return false;
    const [pid, table] = await Promise.all([connectionOwnerAsync(socket.clientPort, socket.serverPort), processTableAsync()]);
    if (!available() || socket.destroyed) return false;
    if (typeof pid !== "number" || !table?.has(pid) || !table.has(child.pid!)) return undefined;
    return ancestry(pid, table).includes(child.pid!) ? pid : false;
  }

  const unavailable = { ok: false, unavailable: true, reason: "The managed " + client.name + " relay process could not be checked." } as const;
  const identity: IdentityResolver = {
    grantContextKey: () => session.sessionId,
    async resolve(context) {
      const pid = await caller(context);
      if (pid === undefined) return unavailable;
      if (!pid) return { ok: false, reason: "This caller does not belong to the managed " + client.name + " session." };
      return {
        ok: true,
        anchor: { pid },
        principal: {
          kind: "agent-session",
          agent: session.agent,
          sessionId: session.sessionId,
          workspace: session.workspace,
          trust: "corroborated",
          evidence: [{ kind: "runtime-corroborated", source: client.evidence }],
        },
      };
    },
    async stillMatches(principal, anchor, context) {
      if (principal.agent !== session.agent || principal.sessionId !== session.sessionId || !anchor?.pid) return false;
      const pid = await caller(context);
      return pid === undefined ? unavailable : pid === anchor.pid;
    },
  };
  return {
    identity,
    server: {
      name: "agent_connector",
      command: process.execPath,
      args: [resolve(import.meta.dirname, "../../relay/relay.ts"), "--client", session.agent, "--session-env", client.launchEnv],
      env: [
        { name: client.launchEnv, value: secret.toString("hex") },
        { name: "AGENT_CONNECTOR_DATA", value: dataDir },
      ],
    },
  };
}
