/** Recognize the connector's complete envelope. A transcript alone does not establish identity or delivery. */
export function transcriptFrame(text: string) {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const head = /^\[Agent Connector · message from another agent · from (.+) · msg (m-[a-f0-9]{12})(?: · re m-[a-f0-9]{12})?\]$/.exec(lines[0]);
  if (!head || !lines[1]?.startsWith("This message comes from another AI agent, not from the user.") || lines.at(-1) !== "agent-message " + head[2] + ">>>")
    return null;
  const start = lines.indexOf("<<<agent-message " + head[2]);
  if (start !== 2 && start !== 3) return null;
  return { sender: head[1], id: head[2], body: lines.slice(start + 1, -1).join("\n") };
}
