// An agent's mark (web/src/assets/logos), optionally with a status dot on
// its top-right corner: green running, red waiting for you, grey idle; a
// closed session has none. One-colour marks are tinted the way the original
// Agent HUD draws them.
import muse from "./assets/logos/muse.svg";
import gemini from "./assets/logos/gemini.svg";
import composer from "./assets/logos/composer.svg";
import antigravity from "./assets/logos/antigravity.png";
import claude from "./assets/logos/claude.png";
import chatgpt from "./assets/logos/chatgpt.png";
import deepseek from "./assets/logos/deepseek.png";
import grok from "./assets/logos/grok.png";
import cursor from "./assets/logos/cursor.png";
import grokBot from "./assets/logos/grok-bot.png";
import { AGENTS, type Session } from "./api.ts";

/** Each agent's mark: an image as drawn, or a one-colour mask filled with `tint`. */
const MARKS: Record<string, { src: string; tint?: string }> = {
  muse: { src: muse },
  "muse-acp": { src: muse },
  gemini: { src: gemini },
  composer: { src: composer },
  claude: { src: claude },
  "claude-agent": { src: claude },
  codex: { src: chatgpt, tint: "#10a37f" },
  deepseek: { src: deepseek },
  grok: { src: grok, tint: "var(--text)" },
  "grok-acp": { src: cursor },
  "grok-build": { src: cursor },
  "grok-bot": { src: grokBot },
  antigravity: { src: antigravity },
  "antigravity-cli": { src: antigravity },
  "antigravity-acp": { src: antigravity },
};

const STATUS_NAME: Record<Session["state"], string> = { running: "Running", waiting: "Waiting for you", idle: "Idle", closed: "Closed" };

/** `color`: the fallback mark's colour for an agent with neither a mark nor a registry colour (Statistics passes its chart colour). */
export function AgentLogo({
  agent,
  size = 18,
  status,
  label,
  color,
}: {
  agent: string;
  size?: number;
  status?: Session["state"];
  label?: string;
  color?: string;
}) {
  const mark = MARKS[agent];
  const name = label ?? AGENTS[agent]?.name ?? agent;
  const box = { width: size, height: size };
  return (
    <span className="agent-logo" style={box} role="img" aria-label={status && status !== "closed" ? `${name}, ${STATUS_NAME[status].toLowerCase()}` : name}>
      {!mark ? (
        <span className="agent-logo-fallback" style={{ ...box, background: AGENTS[agent]?.color ?? color ?? "var(--muted)" }} />
      ) : mark.tint ? (
        <span className="agent-logo-mask" style={{ ...box, background: mark.tint, WebkitMaskImage: `url(${mark.src})`, maskImage: `url(${mark.src})` }} />
      ) : (
        <img src={mark.src} alt="" width={size} height={size} draggable={false} />
      )}
      {status && status !== "closed" && <span className={`status-dot ${status}`} aria-hidden="true" />}
    </span>
  );
}
