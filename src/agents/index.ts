// The agents whose transcripts the engine reads, in one list: the engine (src/main.ts) and anything that needs to
// know what they report (messaging's session owners, src/messaging/integrations/index.ts) read it from here.
import type { Agent } from "./types.ts";
import { claude } from "./claude.ts";
import { codex } from "./codex.ts";
import { grok } from "./grok.ts";
import { grokBuild } from "./grok-build.ts";
import { deepseek } from "./deepseek.ts";

export const TRANSCRIPT_AGENTS: Agent[] = [claude, codex, grok, grokBuild, deepseek];
