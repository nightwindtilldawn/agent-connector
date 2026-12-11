// The text an MCP client receives for a tool's result. The relay uses it for every tool, and context delivery sizes
// its packet with it, so a packet's byte budget covers exactly what the model is given.
export function toolResultText(result: unknown): string {
  return typeof result === "string" ? result : JSON.stringify(result, null, 2);
}
