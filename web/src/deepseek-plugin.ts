// The legacy state did not verify a file. Only use a recognized diagnostic.
const PLUGIN = {
  "other-rows": ["warning", "File matches. Verify other patch rows."],
  installed: ["success", "Matches on disk"],
  different: ["warning", "Different plugin build"],
  mismatch: ["warning", "Check the plugin configuration"],
  off: ["off", "No plugin entry"],
  "no-harness": ["off", "Harness folder not found"],
  "source-unreadable": ["warning", "Check the Connector source"],
  "patch-unreadable": ["warning", "Cannot inspect the patch file"],
  "file-unreadable": ["warning", "Cannot inspect the plugin file"],
  "file-missing": ["warning", "Plugin file missing"],
  "file-changed": ["warning", "Plugin contents changed"],
} as const;

export type PluginDiagnostic = keyof typeof PLUGIN;
export function pluginLine(diagnostic: unknown) {
  return typeof diagnostic === "string" && Object.hasOwn(PLUGIN, diagnostic)
    ? PLUGIN[diagnostic as PluginDiagnostic]
    : (["warning", "Plugin files unverified. Check the engine version."] as const);
}
