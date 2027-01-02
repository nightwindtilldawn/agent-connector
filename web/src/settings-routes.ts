import { AGENTS } from "./api.ts";

export const providers = [
  ["claude", "Claude Code"],
  ["codex", "Codex"],
  ["grok", AGENTS["grok-acp"].name],
  ["deepseek", "DeepSeek"],
  ["antigravity", "Antigravity"],
  ["muse", "Muse"],
];

// Keep row aliases in one place for matching and focus after a directory selection.
const activity = "conversation display conversations activity display compact raw logs";
const width = "width wide layout text message";
const browsers = "browser browsers sign out sign-out signout paired devices revoke";
export const normalize = (query: string) =>
  query
    .toLowerCase()
    .replace(/[&,‐‑–—-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

// This directory is local. Never index account data, project names, evidence or session text.
// Keep the original section IDs so Workbench and Team can link directly to their own destinations.
export const settingsRoutes = [
  {
    id: "general",
    group: "Preferences",
    title: "Settings",
    summary: "Theme, conversation display and width",
    terms: ["general appearance theme system light dark mode color scheme colors windows", activity, width].join(" "),
  },
  {
    id: "notifications",
    group: "Preferences",
    title: "Notifications",
    summary: "Waiting strip, screen position and shortcut",
    terms:
      "desktop waiting strip desktop notifications keyboard shortcut hotkey show when position screen corner display mode working sessions finished turns plan limits adaptive compact counter expanded list",
  },
  {
    id: "agents",
    group: "Management",
    title: "Integrations",
    summary: "Integration setup, models and approval routing",
    terms:
      "agents integration catalog add remove reorder API connection key plugins hooks installation startup trust permissions recovery sessions allowance quota tokens Muse DSH " +
      Object.values(AGENTS)
        .map((a) => a.name)
        .join(" "),
  },
  {
    id: "usage",
    group: "Management",
    title: "Usage",
    summary: "Token history and provider charges",
    terms: "tokens daily usage allowances reports",
  },
  {
    id: "billing",
    group: "Management",
    title: "Spending controls",
    summary: "Usage, allowances, budgets and provider rules",
    terms: "billing api key spending quota charges costs credits subscription managed api reservations",
  },
  {
    id: "messaging",
    group: "Management",
    title: "Access",
    summary: "Browser access, messaging permissions and trust",
    terms:
      browsers +
      " security access rules agent access project access session pairs communication limits registration permissions first contact approvals retention purge reset agent tools relay privacy",
  },
  {
    id: "knowledge",
    group: "Management",
    title: "Knowledge",
    summary: "Project memory, access and records",
    terms: "share policy enrollment permissions evidence observations task memory viewer map universal graph shared preview reasoning library history",
  },
  {
    id: "capabilities",
    group: "Management",
    title: "Diagnostics",
    summary: "Capabilities, accounts and connection health",
    terms: "offline billing simulator example registry installation evidence troubleshooting checks qualification",
  },
] as const;
export type SettingsSection = (typeof settingsRoutes)[number]["id"];

export function usageShortcut(query: string) {
  const phrase = normalize(query);
  const terms = "usage report tokens models spending costs allowances resets trends pending reservations";
  if (/^(models?|spending)$/.test(phrase)) return false;
  return !!phrase && phrase.split(" ").every((word) => terms.split(" ").some((term) => term.startsWith(word)));
}
export function findSettings(query: string) {
  const phrase = normalize(query);
  if (phrase === "usage billing" || phrase === "usage and billing") return settingsRoutes.filter((r) => r.id === "billing");
  const words = phrase.split(" ");
  // The strip owns "Display mode". Prefer exact phrases over words from unrelated labels.
  const matches = settingsRoutes.filter(({ title, summary, group, terms }) => {
    const text = [title, summary, group, terms].join(" ").toLowerCase();
    return words.every((word) => text.includes(word));
  });
  const exact = matches.filter(({ title, summary, terms }) => [title, summary, terms].some((s) => s.toLowerCase().includes(phrase)));
  return exact.length ? exact : matches;
}

// The former standalone destinations now share a panel. Reveal the requested row even
// when the panel is already selected. IDs are static, never taken from user input.
export function settingsTarget(id: SettingsSection, query: string) {
  const phrase = normalize(query);
  const words = phrase.split(" ");
  // Use the directory's substring matching for partial words such as "log" or "device".
  const mentions = (terms: string) => words.some((word) => word && terms.includes(word));
  if (id === "general") {
    if (mentions(width)) return "set-width";
    if (mentions(activity)) return "set-activity";
    return "set-appearance";
  }
  if (id === "messaging") {
    if (mentions(browsers)) return "set-browsers";
    if (phrase.includes("pair")) return "ms-open-pairs";
    if (/consent|except/.test(phrase)) return "ms-consent";
    if (phrase.includes("project")) return "ms-open-projects";
    if (phrase.includes("tool")) return "ms-open-tools";
    if (phrase.includes("first contact")) return "ms-first-contact";
    if (phrase.includes("limit")) return "ms-open-limits";
    if (/retention|privacy|purge|reset/.test(phrase)) return "ms-open-data";
    if (phrase.includes("registration") || phrase.includes("agent access")) return "ms-open-access";
  }
  return undefined;
}
