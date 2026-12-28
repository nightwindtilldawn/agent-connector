// Display scoping only. The registry remains responsible for authority and qualification.
const channels: Record<string, readonly string[]> = {
  claude: ["claude-native", "claude-path"],
  "claude-agent": ["claude-agent-sdk"],
  grok: ["grok-standalone", "grok-unified"],
  antigravity: ["antigravity-cli", "antigravity-desktop"],
};
export function showsClient(provider: string, harness: string) {
  const name = harness.replace(/\/(image|version)$/, "");
  return name === provider || name === provider + "-native" || (Object.hasOwn(channels, provider) && channels[provider].includes(name));
}
