// The qualification surface comes from the reviewed build, never from the tools in a request.
// These are the observed Responses schemas. Dynamic tools omit input length, pattern and
// numeric bounds here. Their host operations still validate inputs independently.
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { caseList, caseRead } from "../../src/knowledge/case-packet.ts";
import type { CodexToolSurface } from "../../src/knowledge/codex-surface.ts";
import { memoryGetSource, memoryPropose, memoryReadReference, memorySearch } from "../../src/knowledge/memory-operations.ts";

const object = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({
  type: "object",
  properties,
  ...(required.length ? { required } : {}),
  additionalProperties: false,
});
const fn = ({ name, description }: { name: string; description: string }, parameters: unknown) => ({
  type: "function",
  name,
  description,
  strict: false,
  parameters,
});
const text = { type: "string" };
const integer = { type: "integer" };
const search = fn(memorySearch, object({ query: text }));
const read = [search, fn(memoryGetSource, object({ revision: text, digest: text }))];
const profiles = {
  probe: [search],
  read,
  observe: [...read, fn(memoryPropose, object({ revision: text, digest: text, start: integer, end: integer }))],
  push: [fn(caseList, object({})), fn(caseRead, object({ path: text, start: integer }, ["path"])), fn(memoryReadReference, object({ ref: text }))],
};
type Profile = keyof typeof profiles;

// Bind every built-in description without storing the provider's text. The same question
// schema was observed on both surfaces. A new wrapper cannot add sibling operations.
const option = object({
  label: { ...text, description: "0e478f6b1f0b9409a04ab9a3eab3926ec2380a9ed481840602d656adcf420ed8" },
  description: { ...text, description: "57464ec2b22dc75b809b17018ac5d0ef2dc3a9c9e0455aa01c3b1ec07eb708fe" },
});
const question = object({
  id: { ...text, description: "1fb3609873bc4740c759d0847cf7ba6902be180680a50d48b68268ecc7655b60" },
  header: { ...text, description: "60575757142b837a07310fbea0e95d2341dd7aae0e547b53dbb7e7ead0aef31d" },
  question: { ...text, description: "d853d3efce0a82ac44fbf51bc8448c890812e3ab0d7f09b5639244d748c068bc" },
  options: { type: "array", description: "56f25e7ff41b66794b88f7398117df53067a534f29ef894584a10fbd8d0c7988", items: option },
});
const request = fn(
  { name: "request_user_input", description: "783ea374eaba01b1c7d453ff177ba9f27f45a6cb9c33a6f5fb1bed00251f00c7" },
  object({ questions: { type: "array", description: "4894fc2bc3f4e1e8d142a91aef88771e913d1a928bd499f455a0edbc9e9ba21d", items: question } }),
);
const builtins = {
  legacy: request,
  message_user: {
    type: "namespace",
    name: "message_user",
    description: "c57f0fa2d6ee48eefdd5edc8176cc6d31b2cf8353dbaa9311386e01b58e75e99",
    tools: [request],
  },
} satisfies Record<CodexToolSurface, unknown>;

function digestDescriptions(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(digestDescriptions);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => [
      k,
      k === "description" && typeof v === "string" ? createHash("sha256").update(v).digest("hex") : digestDescriptions(v),
    ]),
  );
}

function refuse(): never {
  throw new Error("[codex-task] protocol refusal: responses model-tools");
}

// Additional generated harnesses may bind a separate dynamic inventory. The reviewed
// built-in itself remains byte-for-byte pinned, including its description digests.
export function checkCodexBuiltin(raw: unknown, surface: CodexToolSurface) {
  if (!Object.hasOwn(builtins, surface) || !isDeepStrictEqual(digestDescriptions(raw), builtins[surface])) refuse();
}

export function codexBuiltinDigest(surface: CodexToolSurface) {
  if (!Object.hasOwn(builtins, surface)) refuse();
  return createHash("sha256").update(JSON.stringify(builtins[surface])).digest("hex");
}

// Pure comparison also used to replay captures with built-in descriptions already hashed.
export function checkToolSnapshots(observed: readonly unknown[], mode: Profile, surface: CodexToolSurface) {
  if (
    typeof mode !== "string" ||
    !Object.hasOwn(profiles, mode) ||
    typeof surface !== "string" ||
    !Object.hasOwn(builtins, surface) ||
    !Array.isArray(observed)
  )
    refuse();
  const expected = [builtins[surface], ...profiles[mode]];
  for (const tools of observed) if (!isDeepStrictEqual(tools, expected)) refuse();
}

// Every raw request, including retries, must match. A pre-turn refusal has no requests.
// Never accept a digest in place of a description from the client or report any model text.
export function checkModelTools(observed: readonly unknown[], mode: Profile, surface: CodexToolSurface) {
  try {
    const snapshots = observed.map((tools) => {
      if (!Array.isArray(tools) || !tools.length) refuse();
      return [digestDescriptions(tools[0]), ...tools.slice(1)];
    });
    checkToolSnapshots(snapshots, mode, surface);
  } catch {
    refuse();
  }
}
