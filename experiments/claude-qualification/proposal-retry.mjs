import assert from "node:assert/strict";

// Replace exactly one committed response at this disposable workbench. The installed relay
// receives its ordinary rebind challenge and decides whether and how to retry.
export function withholdFirstProposal(server) {
  const path = "/api/v1/agent/tools/memory_propose";
  let captured;
  const observe = (req, res) => {
    if (req.method !== "POST" || req.url !== path) return;
    server.removeListener("request", observe);
    const writeHead = res.writeHead.bind(res);
    const end = res.end.bind(res);
    let challenge = false;
    res.writeHead = (status, ...headers) => {
      challenge = status === 200;
      return writeHead(challenge ? 401 : status, ...headers);
    };
    res.end = (body, ...rest) => {
      if (!challenge) return end(body, ...rest);
      captured = JSON.parse(body).result;
      return end(JSON.stringify({ error: "bind" }));
    };
  };
  server.prependListener("request", observe);
  return () => {
    assert.ok(captured?.candidate?.id, "Expected an actual committed candidate acknowledgement.");
    return captured;
  };
}
