import { AGENTS } from "./api.ts";

// This directory is local. Never index account data, project names, evidence or session text.
// Keep the original section IDs so Workbench and Team can link directly to their own destinations.
export const settingsRoutes = [
  {
    id: "general",
    group: "Preferences",
    title: "General",
    summary: "Theme, conversation display and width",
    terms: "appearance system light dark mode color scheme colors windows conversations compact raw logs wide layout text activity display",
  },
  {
    id: "notifications",
    group: "Preferences",
    title: "Notifications",
    summary: "Waiting strip, screen position and shortcut",
    terms: "hotkey show when position screen corner display mode working sessions finished turns plan limits adaptive compact counter expanded list",
  },
  {
    id: "agents",
    group: "Management",
    title: "Integrations",
    summary: "Integration setup, models and approval routing",
    terms:
      "agents providers plugins hooks installation startup trust permissions recovery sessions allowance quota tokens Muse DSH " +
      Object.values(AGENTS)
        .map((a) => a.name)
        .join(" "),
  },
  {
    id: "billing",
    group: "Management",
    title: "Usage & Billing",
    summary: "Usage, allowances, budgets and provider rules",
    terms: "spending quota charges costs credits subscription managed api reservations",
  },
  {
    id: "messaging",
    group: "Management",
    title: "Access & Security",
    summary: "Browser access, messaging permissions and trust",
    terms:
      "browsers sign out sign-out paired devices project access session pairs communication limits registration permissions first contact approvals retention purge reset agent tools relay privacy",
  },
  {
    id: "knowledge",
    group: "Management",
    title: "Knowledge",
    summary: "Project memory, access and records",
    terms: "share policy enrollment permissions evidence observations task",
  },
  {
    id: "capabilities",
    group: "Management",
    title: "Diagnostics",
    summary: "Capabilities, accounts and connection health",
    terms: "registry installation evidence troubleshooting checks qualification",
  },
] as const;
export type SettingsSection = (typeof settingsRoutes)[number]["id"];

export function findSettings(query: string) {
  const words = query.trim().toLowerCase().split(/\s+/);
  // The strip owns "Display mode". Prefer exact phrases over words from unrelated labels.
  const phrase = words.join(" ");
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
  if (id === "general") {
    if (/width|wide/i.test(query)) return "set-width";
    if (/conversation|activity|display|compact|log/i.test(query)) return "set-activity";
    return "set-appearance";
  }
  if (id === "messaging" && /browser|sign[ -]?out|paired device/i.test(query)) return "set-browsers";
  return undefined;
}
