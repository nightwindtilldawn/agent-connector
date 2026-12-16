import { isDeepStrictEqual } from "node:util";
import type { CodexBuild, CodexToolSurface } from "../../src/knowledge/codex-surface.ts";
import { codexLoopbackProfile, codexPilotProfile } from "../../src/knowledge/codex-task-launcher.ts";

export function requestedSurface(codex: boolean, flags: ReadonlySet<string>): CodexToolSurface {
  if (!flags.has("--surface=message_user")) return "legacy";
  if (!codex || flags.has("--record") || flags.has("--genuine")) throw Error("The message_user surface is generated qualification only.");
  return "message_user";
}

// A successful process exit is insufficient if the final JSON was lost, truncated or belongs to a different run.
// The harness checks native behavior, teardown and accounting at source. Here bind its summary to the candidate.
export function completeCodexEvidence(summary: unknown, build: Pick<CodexBuild, "version" | "sha256" | "toolSurface">) {
  if (!summary || typeof summary !== "object") return false;
  const r = summary as Record<string, unknown>;
  const surface = build.toolSurface ?? "legacy";
  const namespaced = surface === "message_user";
  const profiles = {
    read: codexLoopbackProfile(false, surface),
    observe: codexLoopbackProfile(true, surface),
    push: codexPilotProfile("reference", false, surface),
  };
  if (
    r.provider !== "generated loopback" ||
    r.version !== build.version ||
    r.sha256 !== build.sha256 ||
    r.surface !== surface ||
    !isDeepStrictEqual(r.profiles, profiles) ||
    !Array.isArray(r.results)
  )
    return false;
  const arms = [
    "read",
    "observe",
    "bad-args",
    "stop",
    "deadline",
    "user-input",
    ...(namespaced ? ["user-input-legacy", "user-input-stop"] : []),
    "push",
    "push-lapsed",
    "push-revoked",
    "push-checkpoint-failure",
    "two-thread attribution",
  ];
  const results = r.results;
  return (
    results.length === arms.length &&
    arms.every((arm, i) => {
      const result = results[i];
      if (result?.arm !== arm) return false;
      if (result.arm === "two-thread attribution")
        return (
          result.build === build.version &&
          result.threads === 2 &&
          result.callsAttributed === 2 &&
          result.sameHomeRestart === true &&
          result.ephemeralResumeRefused === true &&
          result.modelRequests === 4
        );
      const refused = ["stop", "deadline", "user-input-stop", "push-lapsed", "push-revoked", "push-checkpoint-failure"].includes(result.arm);
      if (result.outcome !== (refused ? "refused" : "answer")) return false;
      const stages = ["spawned", "bound"];
      if (arm.startsWith("push")) {
        stages.push("call:context", "released");
        if (!refused) stages.push("call:reference", "result");
      } else {
        const events = [
          ...(arm === "bad-args" ? ["search:unavailable"] : []),
          ...(arm !== "user-input-stop" ? ["search:admitted"] : []),
          ...(!refused ? ["read:admitted"] : []),
          ...(arm === "observe" ? ["propose:candidate"] : []),
        ];
        if (!isDeepStrictEqual(result.audit, ["knowledge-grant:recorded", ...events, "knowledge-revoke:recorded"])) return false;
        stages.push(...events.map((e) => "call:" + e.split(":")[0]));
        if (!refused) stages.push("result");
      }
      if (!isDeepStrictEqual(result.stages, stages)) return false;
      if (result.arm.startsWith("user-input"))
        return (
          result.spelling === (namespaced && result.arm !== "user-input-legacy" ? "namespaced" : "legacy") &&
          result.userInput === "refused by Codex" &&
          result.modelRequests === (refused ? 2 : 4) &&
          result.debits === (refused ? 0 : 2)
        );
      if (arm.startsWith("push-")) return result.modelRequests === 0;
      if (arm === "push") return result.modelRequests === 2 && Number.isSafeInteger(result.pushedBytes) && result.pushedBytes > 0 && result.pushedBytes <= 2048;
      if (
        arm === "observe" &&
        !(result.observation?.ownerVisible === true && result.observation?.contentFreeAudit === true && result.observation?.receipt === "candidate")
      )
        return false;
      return result.debits === (refused ? 1 : 2) && result.modelRequests === (refused ? 2 : arm === "read" ? 3 : 4);
    })
  );
}
