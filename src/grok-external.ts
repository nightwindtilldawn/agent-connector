import type { Db } from "./db.ts";
import { grokBuildReplay, grokBuildCwd, grokBuildId, grokBuildValidMeta } from "./agents/grok-build.ts";
import { AgentAccess } from "./messaging/access.ts";
import { canonicalPath } from "./messaging/projects.ts";
import { grokRevoked } from "./grok-recovery.ts";
import { fingerprint, reviewStamp } from "./native-policy.ts";
import { releaseProfile, reviewMaxAge, type InstalledGrokSelection } from "./grok-native-policy.ts";
import type { Registry } from "./registry/registry.ts";
import type { ExternalSession } from "./session-launcher.ts";
import { RECENT_MS } from "./live.ts";

// The discovery row locates history only. Authority and identity come from a separate,
// current load review and the installed client's own listing and exact replay.
export function grokExternal(
  db: Db,
  registry: Registry,
  release: InstalledGrokSelection,
  mode: "owner" | "collaboration",
  key: string,
  home?: string,
): ExternalSession | undefined {
  const nativeId = grokBuildId(key.slice("grok-build:".length));
  if (!nativeId || key !== "grok-build:" + nativeId) return;
  const review = () => reviewStamp({ profile: releaseProfile, maxAge: reviewMaxAge }, registry, release, mode, true);
  const stamp = review();
  if (!stamp) return;
  const indexed = db.prepare("SELECT cwd FROM sessions WHERE key=? AND agent='grok-build' AND session_id=?");
  const meta = grokBuildValidMeta(nativeId, home);
  const cwd = grokBuildCwd(meta);
  const created = meta?.createdAtMs;
  const updated = meta?.updatedAtMs ?? created;
  if (
    !cwd ||
    canonicalPath(cwd) !== release.workspace ||
    !Number.isSafeInteger(created) ||
    created <= 0 ||
    !Number.isSafeInteger(updated) ||
    updated < created ||
    Date.now() - updated < RECENT_MS
  )
    return;
  const access = new AgentAccess(db);
  const current = () => {
    const m = grokBuildValidMeta(nativeId, home);
    return (
      m?.createdAtMs === created &&
      (m.updatedAtMs ?? created) === updated &&
      Date.now() - updated >= RECENT_MS &&
      !m.isArchived &&
      grokBuildCwd(m) === cwd &&
      indexed.get(key, nativeId)?.cwd === cwd &&
      review() === stamp &&
      !grokRevoked(access, nativeId) &&
      !access
        .list()
        .some(({ subject }) =>
          subject.kind === "integration" ? subject.integration === "grok-build" : subject.agent === "grok-build" && subject.sessionId === nativeId,
        )
    );
  };
  if (!current()) return;
  const replay = grokBuildReplay(nativeId, cwd, home);
  if (!replay) return;
  const digest = fingerprint(replay.text);
  const unchanged = () => {
    const again = grokBuildReplay(nativeId, cwd, home);
    return !!again && fingerprint(again.text) === digest;
  };
  return { nativeId, expectedReplay: replay.rows, current, unchanged, token: fingerprint([key, cwd, created, updated, stamp, digest]) };
}
