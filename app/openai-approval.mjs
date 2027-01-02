// Never forward an untrusted action as a worker operation or expose a
// confirmation nonce to the renderer. Cancel is the default.
export async function gptCommand(input, call, decide, owner, claude = false) {
  if (input === null) return (await call({ op: "view" }))?.view;
  if (!owner()) return null;
  if (input.action !== "prompt" && input.action !== "continue") return (await call({ op: "change", input }))?.view;
  const quote = (await call({ op: "prepare", input }))?.approval;
  if (!quote || !owner()) return null;
  const dollars = (cents) => "$" + (cents / 100).toFixed(2);
  const project = quote.project ? (claude ? "Workspace " : "Project ") + quote.project + ". " : "";
  const result = await decide({
    type: "question",
    title: claude ? "Anthropic · Supervised Claude Agent" : "OpenAI · Supervised GPT",
    message: claude
      ? quote.tools
        ? "Allow up to two paid requests to Anthropic?"
        : "Send one paid request to Anthropic?"
      : "Send one paid request to OpenAI?",
    detail:
      project +
      quote.model +
      (claude ? " at api.anthropic.com will receive your message and " : " at api.openai.com will receive your message and ") +
      quote.history +
      (claude && quote.tools
        ? " prior exchanges. Access to notes.txt requires separate approval. A tool result can be sent in a second request. Per request, up to "
        : " prior exchanges. No files or tools. Up to ") +
      quote.max +
      " output tokens.\n\n" +
      "Hold up to " +
      dollars(quote.reservedCents) +
      " before sending. Estimated ceiling " +
      dollars(quote.ceiling) +
      ". Monthly stop " +
      dollars(quote.stopCents) +
      ". Monitored estimates may differ from the final charge.\n\n" +
      quote.prompt,
    buttons: ["Cancel", "Send paid prompt"],
    cancelId: 0,
    defaultId: 0,
    noLink: true,
  });
  if (result?.response !== 1 || !owner()) {
    const view = (await call({ op: "dismiss" }))?.view;
    return view ? { ...view, declined: true } : null;
  }
  return (await call({ op: "confirm", nonce: quote.nonce }))?.view;
}
