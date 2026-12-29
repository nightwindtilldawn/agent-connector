import { createContext, useContext } from "react";
import { Button, ChevronRightIcon, Picker } from "./ui/index.ts";
import type { SettingsSection } from "./settings-routes.ts";
import { AgentLogo } from "./AgentLogo.tsx";

const paths = {
  brand: "M2 12 8 2 14 12 8 22Z M10 12 16 2 22 12 16 22Z",
  work: "M3 4h18v16H3zM10 4v16M10 10h11",
  integrations: "M4 5h6v6H4zM14 13h6v6h-6zM4 15h5v5H4zM17 3v6m-3-3h6",
  usage: "M4 20v-7m6 7V5m6 15v-9m5 9V3",
  access: "M12 2 3.5 5v6c0 5.5 4.4 9 8.5 11 4.1-2 8.5-5.5 8.5-11V5ZM8 11l3 3 5-5",
  knowledge: "M3 4q5-2 9 1 4-3 9-1v15q-5-2-9 1-4-3-9-1zM12 5v15",
  diagnostics: "M2 12h5l3-9 4 18 3-9h5",
  settings: "M9 5V3h6v2l2 1 2-1 3 5-2 1v2l2 1-3 5-2-1-2 1v2H9v-2l-2-1-2 1-3-5 2-1v-2l-2-1 3-5 2 1z M15.5 12a3.5 3.5 0 1 1-7 0 3.5 3.5 0 1 1 7 0",
  reset: "M3 4v6h6M3.5 10a8.5 8.5 0 1 1 1 7",
  find: "M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0ZM15 15l6 6",
  menu: "M3 5h18M3 12h18M3 19h18",
  sun: "M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0M12 1v2m0 18v2M1 12h2m18 0h2M4 4l1.6 1.6M18.4 18.4 20 20M4 20l1.6-1.6M18.4 5.6 20 4",
  moon: "M20 15A9 9 0 0 1 9 4a9 9 0 1 0 11 11Z",
  narrow: "M7 2h10q2 0 2 2v16q0 2-2 2H7q-2 0-2-2V4q0-2 2-2M10 19h4",
  wide: "M2 4h20v13H2zM8 21h8m-4-4v4",
  next: "M9 5l7 7-7 7",
  down: "M5 9l7 7 7-7",
  back: "M15 5l-7 7 7 7",
  x: "M6 6l12 12M18 6 6 18",
  info: "M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M12 11v5m0-9v.5",
  check: "M4 12l5 5L20 6",
  folder: "M3 6V4h7l2 3h9v13H3z",
  lock: "M5 10h14v11H5zM8 10V7a4 4 0 0 1 8 0v3M12 14v3",
  bell: "M4 17h16l-2-4V9a6 6 0 1 0-12 0v4zM10 20q2 2 4 0",
  doc: "M5 3h10l4 4v14H5zM14 3v5h5M9 12h6M9 16h4",
  wallet: "M20 8H4a2 2 0 0 1 0-4h14v4M2 6v12q0 2 2 2h16V8M20 12h-6v4h6",
  user: "M16 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0M4 21v-2a8 5 0 1 1 16 0v2",
};
type Mark = keyof typeof paths;
export function Mark({ name }: { name: Mark }) {
  return (
    <svg
      className="settings-mark"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={name === "brand" ? 2.35 : 1.7}
      strokeLinejoin="round"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path d={paths[name]} />
    </svg>
  );
}

export const providers = [
  ["claude", "Claude Code"],
  ["codex", "Codex"],
  ["grok", "Grok Build"],
  ["deepseek", "DeepSeek"],
  ["antigravity", "Antigravity"],
  ["muse", "Muse"],
];
export const navigation = [
  ["agents", "integrations", "Integrations"],
  ["usage", "usage", "Usage"],
  ["messaging", "access", "Access"],
  ["knowledge", "knowledge", "Knowledge"],
  ["capabilities", "diagnostics", "Diagnostics"],
  ["general", "settings", "Settings"],
] as const;
export const providerTitle = (agent: string) => providers.find(([id]) => id === agent)?.[1] ?? (agent === "claude-agent" ? "Claude Agent" : agent);
export const destination = (section: SettingsSection) =>
  section === "billing" ? "Spending controls" : (navigation.find(([id]) => id === section)?.[2] ?? "Settings");
export const SettingsLinks = createContext<{
  provider: string;
  select: (id: string) => void;
  go: (to: SettingsSection, provider?: string) => void;
  suspended?: boolean;
  days: number;
  setDays: (days: number) => void;
}>({ provider: "claude", select: () => {}, go: () => {}, days: 7, setDays: () => {} });
export function ProviderChoice({ all = false }: { all?: boolean }) {
  const { provider, select } = useContext(SettingsLinks);
  const items = all ? [["all", "All providers"], ...providers] : [...providers];
  if (!items.some(([id]) => id === provider)) items.push([provider, providerTitle(provider)]);
  return (
    <Picker
      label="Provider"
      name="provider"
      options={items.map(([id, label]) => ({ id, label, icon: id === "all" ? undefined : <AgentLogo size={18} agent={id} /> }))}
      value={provider}
      onChange={select}
    />
  );
}
export function Jump({ to, mark, label, detail, agent }: { to: SettingsSection; mark?: Mark; label: string; detail?: string; agent?: string }) {
  const { go, suspended } = useContext(SettingsLinks);
  if (suspended && to === "usage") return null;
  return (
    <Button variant="quiet" className="settings-jump ui-row-link" data-return={to + "-" + (agent ?? "") + "-" + label} onClick={() => go(to, agent)}>
      {mark ? <Mark name={mark} /> : agent ? <AgentLogo agent={agent} size={21} /> : null}
      <span>{label}</span>
      {detail && <small>{detail}</small>}
      <ChevronRightIcon />
    </Button>
  );
}
