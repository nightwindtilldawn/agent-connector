// The native reply route carries text. A stable, opaque label travels with a thread's messages
// so the transcript still identifies the thread after reload, rename or eviction of local delivery
// records. Never send a workstream's name, purpose, project path or internal id as context.
// A label is only a display hint. It grants nothing and can't establish authorship.
export async function threadLabel(stream: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("team-thread/1:" + stream));
  return Array.from(new Uint8Array(digest, 0, 16), (n) => n.toString(16).padStart(2, "0")).join("");
}

export async function threadIndex(streams: readonly { id: string }[]): Promise<Map<string, string>> {
  return new Map(await Promise.all(streams.map(async ({ id }) => [await threadLabel(id), id] as const)));
}

export const threadMessage = async (stream: string, text: string): Promise<string> => `[Team thread ${await threadLabel(stream)}]\n${text}`;

export function readThread(text: string, threads?: ReadonlyMap<string, string>) {
  const match = /^\[Team thread ([a-f0-9]{32})\]\r?\n/.exec(text);
  const workstream = match && threads?.get(match[1]);
  return workstream && match ? { workstream, text: text.slice(match[0].length) } : { text };
}
