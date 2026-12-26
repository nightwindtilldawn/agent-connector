// What a delivery meets between its decision and its handoff on the composed engine (test/team-engine.ts): a change made
// during the look at its recipient's folder, the messages that wait for it, and what was handed over in the end. For
// team-permission.test.ts and team-turn-paths.test.ts.
import assert from "node:assert/strict";
import type { SendResult } from "../src/messaging/messenger.ts";
import type { AgentSessionPrincipal } from "../src/messaging/principal.ts";
import { idOf, type Setup } from "./team-engine.ts";

export const revoke = (s: Setup, session: string) => s.access.revoke({ kind: "session", agent: "test", sessionId: idOf(session) });

/** From now on `change` happens once: when the engine has looked at the recipient's folder, before it goes on. Says whether it has. */
export function duringLook({ s, to }: { s: Setup; to: string }, change: () => unknown) {
  const look = s.integrations.beforeHandoff!;
  let changed = false;
  s.integrations.beforeHandoff = (agent, session) => {
    const made = look(agent, session);
    if (`${agent}:${session}` !== to || changed) return made;
    return made?.then(async (seen) => {
      assert.deepEqual(seen, [true], "the engine's own look was made");
      assert.equal(sentTo(s, to), 0);
      changed = true;
      await change();
      return seen;
    });
  };
  return () => changed;
}
/** How many messages were handed over to a session. */
export const sentTo = (s: Setup, session: string) => s.dispatched.filter((d) => d.to === session).length;

let keys = 0;
/** An idempotency key nothing used yet. */
export const nextKey = () => `p${++keys}`;
/** A session's message, from the folder it is in now, or the owner's. */
export function send(s: Setup, from: string | "owner", to: string, requireReply = false): Promise<SendResult> {
  const session = s.integrations.get("test")!.sessions!;
  const principal: AgentSessionPrincipal | null = from === "owner" ? null : { ...s.principal(from), workspace: session.folderNow!(idOf(from)) ?? null };
  return s.messenger.send({
    from: principal ?? { kind: "user" },
    presenter: from === "owner" ? "user" : from,
    idempotencyKey: nextKey(),
    to: { agent: "test", sessionId: idOf(to) },
    text: "Go on.",
    requireReply,
  });
}
