import { apiProviders } from "../../src/api-routes/provider-catalog.ts";
import { findSettings, normalize, providers, settingsRoutes, settingsTarget, usageShortcut, type SettingsSection } from "./settings-routes.ts";

export interface SearchResult {
  id: SettingsSection;
  target?: string;
  provider?: string;
  title: string;
  summary: string;
  group: string;
}

const accessTerms = "access rules trust security permissions";

// Public navigation metadata only. The active editor decides what is available on arrival.
const rows: [SettingsSection, string, string, string][] = [
  ["usage", "usage-allowance", "Allowances", "plan limits reset times resets quota remaining percentage five hour 5 hour weekly subscription"],
  ["billing", "billing-default", "Default billing policy", "mode global subscription only monitored strict budget monthly per task"],
  ["notifications", "set-strip", "Floating notifications", "desktop waiting strip"],
  ["notifications", "set-strip-style", "Notification style", "traditional strip agent hud dock"],
  ["notifications", "set-strip-monitor", "Monitor", "notifications display screen"],
  ["notifications", "set-strip-size", "Notification size", "small medium large"],
  ["notifications", "set-strip-opacity", "Opacity", "notification transparency"],
  ["notifications", "set-strip-topmost", "Always on top", "floating notifications"],
  ["notifications", "set-strip-snap", "Snap to screen edges", "edge snapping"],
  ["notifications", "set-strip-privacy", "Privacy mode", "hide names workstreams notifications"],
  ["notifications", "set-strip-previews", "Show session details", "notification previews"],
  ["notifications", "set-strip-sounds", "Notification sounds", "alert sound"],
  ["notifications", "set-strip-quiet", "Quiet hours", "silence mute sound hours start end"],
  ["notifications", "set-strip-motion", "Reduce motion", "reduced motion animation"],
  ["notifications", "set-hud-orientation", "Dock layout", "agent hud orientation horizontal vertical follow edge"],
  ["notifications", "set-hud-agents", "Agent visibility", "hud active all agents"],
  ["notifications", "set-hud-indicators", "Allowance rings", "hud indicators"],
  ["notifications", "set-hud-minimized", "Minimize to counter", "agent hud minimized"],
  ["notifications", "set-hud-animation", "Message animation", "agent hud paper plane envelope"],
  ["notifications", "set-strip-reset", "Reset to defaults", "notifications waiting strip"],
  ["notifications", "set-strip-position", "Screen position", "corner placement waiting strip"],
  ["notifications", "set-strip-when", "Show when", "waiting strip visibility"],
  ["notifications", "set-strip-mode", "Display mode", "adaptive compact counter expanded list waiting strip"],
  ["notifications", "set-strip-working", "Working sessions", "waiting strip"],
  ["notifications", "set-strip-finished", "Finished turns", "waiting strip"],
  ["notifications", "set-strip-limits", "Remaining allowance", "waiting strip plan limits"],
  ["notifications", "set-shortcut", "Keyboard shortcut", "hotkey shortcuts"],
  ["agents", "integration-catalog", "Add integration", "catalog apps hide remove shortcuts preview available added Gemini API"],
  ["messaging", "access-rules", "Access rules", accessTerms],
  ["messaging", "ms-enabled", "Agent messaging", "communication permission enabled"],
  ["messaging", "ms-first-contact", "First contact", "require approval"],
  ["messaging", "ms-consent", "Project exceptions", "first contact consent"],
  ["messaging", "ms-open-projects", "Projects and directions", "project access messaging permissions"],
  ["messaging", "ms-open-pairs", "Session pairs", "approved messaging"],
  ["messaging", "ms-open-access", "Agent access", "registration revocations"],
  ["messaging", "ms-open-tools", "Agent tools", "relay mcp"],
  ["messaging", "ms-open-limits", "Communication limits", "messaging message size approvals timeout exchange budget"],
  ["messaging", "ms-open-data", "Data and privacy", "retention purge reset and cleanup"],
  ["knowledge", "knowledge-enrollment", "Project enrollment", "enrolled withdraw project memory knowledge"],
  ["knowledge", "memory-sessions", "Shared Memory", "sessions permissions access policy project trusted manual"],
  ["knowledge", "memory-access", "Memory sessions", "session code approve revoke access exclusions"],
  ["knowledge", "memory-records", "Shared records", "memory retained evidence revisions observations"],
  ["knowledge", "owner-records", "Your records", "owner submissions excerpt correction sharing"],
  ["knowledge", "project-evidence", "Find evidence", "search project evidence excerpts"],
  ["capabilities", "api-routes", "Offline billing simulator", "example preview"],
  ["capabilities", "diagnostic-providers", "Integration health", "registry troubleshooting"],
  ["capabilities", "local-compatibility", "Local compatibility", "installation identities offline check history"],
  ["usage", "usage-budget", "Budgets", "spending budget reservations reserved pending"],
  ["billing", "billing-providers", "Provider rules", "spending controls provider managed overrides"],
];

// Match complete shortcuts so “provider rules” cannot combine words from unrelated Access rows.
const shortcuts = new Map([
  ["provider shortcuts", "access rules"],
  ["approval routing and agent trust", "access rules"],
  ["agent trust", "access rules"],
  ["spending limits and billing rules", "spending controls"],
]);

const aliases = [
  ["anthropic", "claude"],
  ["openai", "codex"],
  ["xai", "grok"],
  ["dsh", "deepseek"],
  ...providers.map(([id, name]) => [normalize(name), id]),
  ["grok build", "grok"],
  ["cursor", "grok"],
  ...providers.map(([id]) => [id, id]),
];

export function searchSettings(query: string, suspended = false): SearchResult[] {
  const phrase = normalize(query);
  const results: SearchResult[] = [];
  const scope = aliases.find(([name]) => (" " + phrase + " ").includes(" " + name + " "));
  const provider = scope?.[1];
  const text = scope ? (" " + phrase + " ").replace(" " + scope[0] + " ", " ").trim() : phrase;
  const terms = phrase === "anthropic" ? "api" : (shortcuts.get(text) ?? text);
  // CLI history and billing are distinct from native Build. Never send CLI searches to Build.
  if (provider === "grok" && /\b(cli|bot)\b/.test(terms)) return [];
  const words = terms.split(" ");
  const matches = (text: string) =>
    !!terms &&
    words.every((word) =>
      normalize(text)
        .split(" ")
        .some((part) => part.startsWith(word)),
    );
  function add(id: SettingsSection, title: string, target?: string, agent?: string, summary?: string) {
    if (id === "usage" && suspended) return;
    if (results.some((r) => r.id === id && r.target === target && r.provider === agent)) return;
    const page = settingsRoutes.find((p) => p.id === id)!;
    const name = providers.find(([key]) => key === agent)?.[1];
    results.push({
      id,
      title,
      target: target ?? (id === "usage" ? "usage-activity" : undefined),
      provider: agent,
      summary: summary ?? [name, page.title].filter(Boolean).join(" · "),
      group: phrase ? "Results" : agent && agent !== "all" ? "Integrations" : page.group,
    });
  }
  const exact = settingsRoutes.find((r) => normalize(r.title) === phrase);
  if (exact && exact.id !== "billing" && exact.id !== "notifications") {
    add(exact.id, exact.title, undefined, exact.id === "usage" || exact.id === "capabilities" ? "all" : undefined, exact.summary);
    return results;
  }
  const routeName = providers.find(([id]) => id === provider)?.[1];
  const scoped = providers.filter(([id]) => !provider || id === provider);
  if (!terms) {
    if (!provider) for (const route of settingsRoutes) add(route.id, route.title, undefined, route.id === "usage" ? "all" : undefined, route.summary);
    for (const [id, name] of scoped) {
      add("agents", name, undefined, id, "Integrations");
      if (provider) {
        add("usage", "Usage", undefined, id, name);
        add("billing", "Spending controls", "budget-" + id, id, name);
        add("messaging", "Access rules", "access-rules", id, name);
        add("capabilities", "Diagnostics", undefined, id, name);
      }
    }
    return results;
  }
  // The optional Claude Agent host owns its own measurements. It isn't a Claude Code override
  // or an ordinary Usage source. Neither searching nor following this result starts that host.
  const reports = "agent api billing spending controls provider rules budgets usage report costs history tokens";
  const api = words.includes("api") || scope?.[0] === "anthropic" || (provider === "claude" && words.includes("agent") && matches(reports));
  if (provider === "claude" && api && /budget|billing|spending|usage|report|cost|history|token/.test(terms) && matches(reports)) {
    if (suspended && /usage|report|cost|history|token/.test(terms)) return results;
    add("agents", "Anthropic API", "claude-agent-budget", "claude-agent", "Monitored Budget when available, otherwise setup requirements");
    return results;
  }
  if (api && matches("api connection key budget budgets requirements setup agent preview")) {
    for (const [id] of scoped) {
      const item = apiProviders.find((p) => p.agent === id);
      if (id === "claude") add("agents", "Anthropic API", "claude-api-preview", id);
      else if (item) add("agents", (item.id === "xai-api" ? "xAI" : item.name) + " API", "api-" + item.id + "-agent", id);
    }
    if (results.length) return results;
  }
  if (api && provider) return [];
  if (provider && matches("billing spending controls provider rules budgets subscription only managed strict monitored credits overrides monthly")) {
    add("billing", "Spending controls", "budget-" + provider, provider);
    return results;
  }
  if (provider && matches(accessTerms)) {
    add("messaging", "Access rules", "access-rules", provider);
  }
  if (!provider) {
    if (terms === "spending controls") add("billing", "Spending controls", "billing-default", undefined, "Default billing policy and provider rules");
    for (const [id, name] of providers) if (normalize(name).startsWith(terms)) add("agents", name, undefined, id, "Integrations");
    for (const [page, target, title, synonyms] of rows) {
      if (matches(title + " " + synonyms)) add(page, title, target, page === "usage" || target === "diagnostic-providers" ? "all" : undefined);
    }
  }
  if (matches("default model models new session choose in ask each time supported sessions session type") && /model|ask each|session/.test(terms)) {
    for (const [id] of scoped) {
      const model = /model|ask each/.test(terms);
      const custom = ["grok", "muse", "antigravity"].includes(id);
      add(
        "agents",
        custom ? "Configuration" : model ? "Default model" : "Supported sessions",
        id + (custom ? "-configuration" : model ? "-model" : "-sessions"),
        id,
      );
    }
  }
  if (matches("startup start with agent connector team")) {
    for (const [id] of scoped) if (["grok", "muse", "antigravity"].includes(id)) add("agents", "Startup and configuration", id + "-configuration", id);
  }
  if (
    matches("integration details connection accounts plugins hooks installation advanced setup recovery finish setup sign in login authentication settings")
  ) {
    for (const [id] of scoped) add("agents", "Integration details", id + "-details", id);
  }
  if (matches("approval approvals routing receive requests permissions hooks")) {
    for (const [id] of scoped) if (id === "claude" || id === "codex") add("agents", "Receive approval requests", "agent-" + id + "-approvals", id);
  }
  if (
    usageShortcut(terms) ||
    matches("usage report plan limits reset times remaining quotas allowances models costs tokens spending history trends 5 hour five weekly percentage")
  ) {
    if (!results.some((r) => r.id === "usage"))
      add("usage", provider ? "Usage" : "Usage report", undefined, provider ?? "all", routeName ?? "Activity and allowances");
    if (usageShortcut(terms)) return results;
  }
  // Retain old names, partial words and page-level aliases. Global entries never inherit a provider label.
  for (const route of findSettings(terms)) {
    const { id, title, summary } = route;
    if (results.some((r) => r.id === id)) continue;
    if (provider && !["agents", "usage", "billing", "capabilities"].includes(id)) continue;
    const target = settingsTarget(id, terms);
    const landing = provider && id === "billing" ? "budget-" + provider : target;
    const direct =
      landing === "set-appearance"
        ? "Theme"
        : landing === "set-width"
          ? "Conversation width"
          : landing === "set-activity"
            ? "Conversation display"
            : landing === "set-browsers"
              ? "Browser access"
              : undefined;
    if (direct) {
      add(id, direct, landing);
      continue;
    }
    add(id, provider ? routeName + " · " + title : title, landing, provider ?? (id === "usage" ? "all" : undefined), summary);
  }
  return results;
}
