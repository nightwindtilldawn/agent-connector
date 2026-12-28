import { AGENTS } from "./api.ts";

// This directory is local. Never index account data, project names, evidence or session text.
// Keep the original section IDs so Workbench and Team can link directly to their own destinations.
export const settingsRoutes = [
  {
    id: "general",
    group: "Preferences",
    title: "Appearance",
    summary: "Theme and Windows color scheme",
    terms: "system light dark mode colors general",
  },
  {
    id: "conversations",
    group: "Preferences",
    title: "Conversations",
    summary: "Activity display and message width",
    terms: "compact raw logs wide layout text",
  },
  {
    id: "notifications",
    group: "Preferences",
    title: "Waiting strip",
    summary: "Desktop notifications and keyboard shortcut",
    terms: "hotkey show when position screen corner display mode working sessions finished turns plan limits adaptive compact counter expanded list",
  },
  { id: "browsers", group: "Management", title: "Browser access", summary: "Sign out paired browsers", terms: "security sign-out devices revoke" },
  {
    id: "agents",
    group: "Management",
    title: "Agents",
    summary: "Integration setup, models and approval routing",
    terms:
      "providers plugins hooks installation startup trust permissions recovery sessions allowance quota tokens Muse DSH " +
      Object.values(AGENTS)
        .map((a) => a.name)
        .join(" "),
  },
  {
    id: "billing",
    group: "Management",
    title: "Usage & Billing",
    summary: "Spending, budgets and provider rules",
    terms: "charges costs credits subscription managed api reservations",
  },
  {
    id: "capabilities",
    group: "Management",
    title: "Capabilities",
    summary: "Diagnostics, accounts and installation evidence",
    terms: "health troubleshooting registry checks qualification",
  },
  {
    id: "messaging",
    group: "Management",
    title: "Messaging",
    summary: "Project access, session pairs and communication limits",
    terms: "registration permissions first contact approvals retention purge reset agent tools relay privacy",
  },
  {
    id: "knowledge",
    group: "Management",
    title: "Knowledge",
    summary: "Project memory, access and records",
    terms: "share policy enrollment permissions evidence observations task",
  },
] as const;
export type SettingsSection = (typeof settingsRoutes)[number]["id"];

export function findSettings(query: string) {
  const words = query.trim().toLowerCase().split(/\s+/);
  return settingsRoutes.filter(({ title, summary, group, terms }) => {
    const text = [title, summary, group, terms].join(" ").toLowerCase();
    return words.every((word) => text.includes(word));
  });
}
