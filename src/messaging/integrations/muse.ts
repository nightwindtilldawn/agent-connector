// Stored Muse Code sessions as a read-only Workbench source (docs/muse.md).
// Everything here speaks MSP to a host the caller supplies. Nothing locates a
// client, starts a process, signs in or reads a profile. The message shapes are
// assumptions exercised against a scripted peer only.
import { sep } from "node:path";
import type { Readable, Writable } from "node:stream";
import type { SessionView } from "../../api-types.ts";
import type { ConversationItem } from "../../agents/types.ts";
import { MspClient, type MspObject } from "../../msp-client.ts";
import type { AgentIntegration } from "../integration.ts";
import { canonicalPath } from "../projects.ts";

export const MUSE = "muse";
/** One billing row for every Muse route. An override for another provider never applies. */
export const MUSE_PROVIDER = "muse";
const PAGE = 50;
const MAX_SESSIONS = 200;
const MAX_ITEMS = 100;
const MAX_CONVERSATIONS = 20;
const TEXT_LIMIT = 32000;
const HISTORY_ONLY = "Stored Muse Code history. Replies are not available.";

export function record(value: unknown): MspObject | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as MspObject) : undefined;
}

/** Open the connection. No capability request and no experimental opt-in. */
export async function museHandshake(client: MspClient, timeoutMs = 15_000) {
  const result = await client.request("initialize", { clientInfo: { name: "agent-connector", version: "0.1.0" } }, timeoutMs);
  const fingerprint = record(result.schema)?.fingerprint;
  if (typeof fingerprint !== "string" || !/^sha256:[a-f0-9]{64}$/.test(fingerprint)) throw Error("The MSP host did not identify its schema.");
  // The host rejects every other request until this notification.
  client.notify("initialized");
  return result;
}

/** Check only the browser sign-in in the managed profile. No session or stored history is requested.
 * The real 1.5 host requires a machine identifier and the experimental account capability. */
export async function museBrowserAccount(input: Writable, output: Readable, home: string, signal: AbortSignal) {
  const client = new MspClient(input, output, { signal });
  try {
    client.onNotification = (method) => {
      if (method.startsWith("account/")) client.close();
    };
    const hello = await client.request(
      "initialize",
      { clientInfo: { name: "agent_connector", version: "0.1.0" }, capabilities: { experimentalApi: true } },
      15000,
    );
    if (hello.experimentalApi !== true || canonicalPath(hello.museHome) !== canonicalPath(home)) throw Error("Unexpected Muse profile.");
    client.notify("initialized", {});
    const state = await client.request("account/read", {}, 15000);
    // A response and an invalidating notification can share a single read.
    if (!client.open) throw Error("Account changed during verification.");
    if (
      state.state !== "accountLogin" ||
      state.credentialRequired !== true ||
      typeof state.label !== "string" ||
      !state.label.trim() ||
      state.label.length > 512
    )
      return;
    return state.label;
  } finally {
    client.close();
  }
}

function time(value: unknown) {
  const at = typeof value === "string" && value.length <= 64 ? Date.parse(value) : Number.NaN;
  return Number.isSafeInteger(at) && at > 0 ? at : null;
}

/** Display rows for top-level sessions of one workspace whose log is inside the selected root, with the log that identifies each. */
function storedSession(value: unknown, root: string, workspace: string): { row: SessionView; log: string } | undefined {
  const s = record(value);
  if (!s || typeof s.sessionId !== "string" || !/^[\w-]{1,128}$/.test(s.sessionId)) return;
  if (canonicalPath(s.workspaceRoot) !== workspace) return;
  const log = canonicalPath(s.path);
  if (!log?.startsWith(root + sep)) return;
  // Ownership that is absent, unknown or subordinate is never shown as a top-level session.
  if (s.parentSessionId !== undefined || (s.kind !== undefined && s.kind !== "root")) return;
  const title = [s.name, s.title, s.generatedName].find((v) => typeof v === "string" && v.trim()) as string | undefined;
  const row: SessionView = {
    key: MUSE + ":" + s.sessionId,
    agent: MUSE,
    sessionId: s.sessionId,
    title: title?.trim().slice(0, 200) ?? null,
    cwd: workspace,
    client: "Muse Code",
    startedAt: time(s.createdAt),
    updatedAt: time(s.updatedAt) ?? time(s.createdAt),
    // A stored record says nothing about a live process.
    state: "closed",
    reachable: false,
    model: typeof s.modelId === "string" ? s.modelId.slice(0, 100) : null,
    tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0, calls: 0 },
  };
  return { row, log };
}

/** Committed owner and agent text only. Reasoning, tool input and unknown kinds are never kept. */
export function museItems(items: unknown): ConversationItem[] | undefined {
  if (!Array.isArray(items)) return;
  const rows: ConversationItem[] = [];
  for (const raw of items) {
    const item = record(raw);
    const role = item?.kind === "userMessage" ? "user" : item?.kind === "agentMessage" ? "assistant" : undefined;
    if (!item || !role || typeof item.itemId !== "string" || !item.itemId || typeof item.text !== "string" || !item.text) continue;
    rows.push({ id: item.itemId.slice(0, 128), role, text: item.text.slice(0, TEXT_LIMIT) });
  }
  return rows.slice(-MAX_ITEMS);
}

export interface MuseHistoryOptions {
  /** The host's data folder. Required, never defaulted, and the host must report the same folder. */
  root: string;
  workspace: string;
  input: Writable;
  output: Readable;
  signal?: AbortSignal;
  changed?: () => void;
  timeoutMs?: number;
}

export interface MuseHistory {
  /** Reads the stored session list again. Rejects when the host is gone or answers out of contract. */
  refresh(): Promise<void>;
  list(limit: number, id?: string): SessionView[];
  /** Cached text, or an empty list while one bounded read is outstanding. */
  conversation(sessionId: string, limit: number): ConversationItem[] | null;
  close(): void;
}

export async function museHistory(options: MuseHistoryOptions): Promise<MuseHistory> {
  const root = canonicalPath(options.root);
  const workspace = canonicalPath(options.workspace);
  if (!root || root !== options.root || !workspace || workspace !== options.workspace)
    throw Error("Muse history needs an existing canonical root and workspace.");
  const timeout = options.timeoutMs ?? 15_000;
  const client = new MspClient(options.input, options.output, { signal: options.signal });
  let rows: SessionView[] = [];
  // The log each listed session was identified by, and a count of listings.
  let logs = new Map<string, string>();
  let listing = 0;
  const conversations = new Map<string, ConversationItem[]>();
  const loading = new Set<string>();
  // History is one-directional. A host that asks for anything is disconnected once its request is answered,
  // and no response whose frame follows the request is used.
  let refused = false;
  client.onRequest = () => {
    refused = true;
    queueMicrotask(() => client.close("unexpected request"));
    return undefined;
  };
  const CLOSED = "The MSP connection closed before a valid response.";
  try {
    const initialized = await museHandshake(client, timeout);
    if (canonicalPath(initialized.museHome) !== root) throw Error("The MSP host serves a different profile.");
  } catch (error) {
    client.close();
    throw error;
  }

  async function refresh() {
    const next: SessionView[] = [];
    const seen = new Map<string, string>();
    let cursor: string | null = null;
    for (let page = 0; page < MAX_SESSIONS / PAGE; page++) {
      let valid = false;
      const result: MspObject = await client.request("session/list", { workspaceRoot: workspace, limit: PAGE, ...(cursor && { cursor }) }, timeout, () => {
        valid = !refused;
      });
      if (!valid) throw Error(CLOSED);
      const sessions = result.sessions;
      if (!Array.isArray(sessions) || sessions.length > PAGE || (result.nextCursor !== null && typeof result.nextCursor !== "string")) {
        client.close("malformed");
        throw Error("The MSP host returned an invalid session page.");
      }
      for (const raw of sessions) {
        const stored = storedSession(raw, root!, workspace!);
        if (!stored || seen.has(stored.row.sessionId)) continue;
        seen.set(stored.row.sessionId, stored.log);
        next.push(stored.row);
      }
      cursor = result.nextCursor as string | null;
      if (!cursor || cursor.length > 1024) break;
    }
    rows = next.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    // Text read for an id belongs to the log it was listed with. A changed identity is another session.
    for (const id of conversations.keys()) if (seen.get(id) !== logs.get(id)) conversations.delete(id);
    logs = seen;
    listing++;
    options.changed?.();
  }

  async function load(id: string) {
    loading.add(id);
    const listed = listing;
    let items: ConversationItem[] = [];
    try {
      let valid = false;
      const result = await client.request("session/read", { sessionId: id, excludeItems: false }, timeout, () => {
        valid = !refused;
      });
      // The read must name the listed session in full: id, workspace, top-level ownership and the same log inside the root.
      const read = storedSession(result.session, root!, workspace!);
      if (valid && read?.row.sessionId === id && read.log === logs.get(id)) items = museItems(result.items) ?? [];
    } catch {
      // A refused or lost read leaves an empty view. It is not repeated.
    }
    loading.delete(id);
    // A listing that was replaced meanwhile no longer vouches for this read.
    if (listed !== listing || !logs.has(id)) return options.changed?.();
    conversations.set(id, items);
    if (conversations.size > MAX_CONVERSATIONS) conversations.delete(conversations.keys().next().value!);
    options.changed?.();
  }

  await refresh().catch((error) => {
    client.close();
    throw error;
  });
  return {
    refresh,
    list: (limit, id) => (limit <= 0 ? [] : rows.filter((row) => !id || row.sessionId === id).slice(0, limit)).map((row) => ({ ...row })),
    conversation(id, limit) {
      if (!rows.some((row) => row.sessionId === id)) return null;
      const cached = conversations.get(id);
      if (cached) return cached.slice(-Math.max(1, Math.min(MAX_ITEMS, limit))).map((item) => ({ ...item }));
      if (client.open && !loading.has(id) && loading.size < 4) void load(id);
      return [];
    },
    close: () => client.close(),
  };
}

/** History only. No identity, sessions, delivery, replies, interrupt or tools. */
export function museIntegration(history?: Pick<MuseHistory, "list" | "conversation">): AgentIntegration {
  return {
    id: MUSE,
    name: "Muse Code",
    billing: { provider: MUSE_PROVIDER, note: "Billing cannot be verified. Stored history only." },
    workbench: {
      desktopOnly: true,
      list: (limit, id) => history?.list(limit, id) ?? [],
      conversation: (id, limit) => history?.conversation(id, limit) ?? null,
      footer: () => ({ kind: "readonly", title: HISTORY_ONLY }),
    },
  };
}
