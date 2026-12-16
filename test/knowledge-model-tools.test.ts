import assert from "node:assert/strict";
import { test } from "node:test";
import { checkModelTools, checkToolSnapshots } from "../experiments/codex-qualification/model-tools.ts";
import { CASE_OPERATIONS } from "../src/knowledge/case-packet.ts";
import { MEMORY_OBSERVE_OPERATIONS, MEMORY_PUSHED_REFERENCE_OPERATIONS, MEMORY_READ_OPERATIONS, memorySearch } from "../src/knowledge/memory-operations.ts";
import { classifyQualificationFailure } from "../src/knowledge/qualified-builds.ts";

// Recorded question tool with SHA-256 replacing each description string. The older client
// exposed the same nested operation directly. Dynamic schemas on both clients keep types only.
const namespace = {
  type: "namespace",
  name: "message_user",
  description: "c57f0fa2d6ee48eefdd5edc8176cc6d31b2cf8353dbaa9311386e01b58e75e99",
  tools: [
    {
      type: "function",
      name: "request_user_input",
      description: "783ea374eaba01b1c7d453ff177ba9f27f45a6cb9c33a6f5fb1bed00251f00c7",
      strict: false,
      parameters: {
        type: "object",
        properties: {
          questions: {
            type: "array",
            description: "4894fc2bc3f4e1e8d142a91aef88771e913d1a928bd499f455a0edbc9e9ba21d",
            items: {
              type: "object",
              properties: {
                header: { type: "string", description: "60575757142b837a07310fbea0e95d2341dd7aae0e547b53dbb7e7ead0aef31d" },
                id: { type: "string", description: "1fb3609873bc4740c759d0847cf7ba6902be180680a50d48b68268ecc7655b60" },
                options: {
                  type: "array",
                  description: "56f25e7ff41b66794b88f7398117df53067a534f29ef894584a10fbd8d0c7988",
                  items: {
                    type: "object",
                    properties: {
                      description: { type: "string", description: "57464ec2b22dc75b809b17018ac5d0ef2dc3a9c9e0455aa01c3b1ec07eb708fe" },
                      label: { type: "string", description: "0e478f6b1f0b9409a04ab9a3eab3926ec2380a9ed481840602d656adcf420ed8" },
                    },
                    required: ["label", "description"],
                    additionalProperties: false,
                  },
                },
                question: { type: "string", description: "d853d3efce0a82ac44fbf51bc8448c890812e3ab0d7f09b5639244d748c068bc" },
              },
              required: ["id", "header", "question", "options"],
              additionalProperties: false,
            },
          },
        },
        required: ["questions"],
        additionalProperties: false,
      },
    },
  ],
};
const question = namespace.tools[0];
const modes = {
  read: MEMORY_READ_OPERATIONS,
  observe: MEMORY_OBSERVE_OPERATIONS,
  push: [...CASE_OPERATIONS, ...MEMORY_PUSHED_REFERENCE_OPERATIONS],
  probe: [memorySearch],
};
function hostTools(mode: keyof typeof modes) {
  return modes[mode].map(({ name, description, inputSchema }) => ({
    type: "function",
    name,
    description,
    strict: false,
    parameters: {
      ...inputSchema,
      properties: Object.fromEntries(Object.entries(inputSchema.properties as Record<string, { type: string }>).map(([k, { type }]) => [k, { type }])),
    },
  }));
}

const material = (error: Error) => {
  assert.equal(error.message, "[codex-task] protocol refusal: responses model-tools");
  assert.deepEqual(classifyQualificationFailure(String(error)), { material: true, reason: "responses model-tools" });
  return true;
};

test("Codex qualification pins the reviewed surface on each request and retry", () => {
  for (const mode of ["read", "observe", "push", "probe"] as const) {
    const dynamic = hostTools(mode);
    for (const [surface, expected, other] of [
      ["legacy", question, namespace],
      ["message_user", namespace, question],
    ] as const) {
      const tools = [expected, ...dynamic];
      checkToolSnapshots([tools, structuredClone(tools)], mode, surface);
      checkModelTools([], mode, surface);
      // Never trust a wire description claiming to be a digest.
      assert.throws(() => checkModelTools([tools], mode, surface), material);
      for (const changed of [
        null,
        [],
        [expected],
        dynamic,
        tools.map((t) => t.name),
        [other, ...dynamic],
        [...dynamic, expected],
        [{ ...namespace, name: "request_user_input" }, ...dynamic],
        [{ ...question, name: "message_user" }, ...dynamic],
        [expected, { ...namespace, name: dynamic[0].name }, ...dynamic.slice(1)],
        [expected, other, ...dynamic],
        [...tools, dynamic[0]],
        [expected, ...dynamic.slice(1), { ...dynamic[0], name: "extra" }],
        [expected, { ...dynamic[0], strict: true }, ...dynamic.slice(1)],
        [expected, { ...dynamic[0], parameters: {} }, ...dynamic.slice(1)],
        [expected, { ...dynamic[0], description: "changed" }, ...dynamic.slice(1)],
      ])
        assert.throws(() => checkToolSnapshots([tools, changed], mode, surface), material);
    }
  }
});

test("a message namespace has exactly one reviewed operation, schema and set of metadata", () => {
  const dynamic = hostTools("read");
  const tools = [namespace, ...dynamic];
  for (const change of [
    { name: "other" },
    { type: "function" },
    { description: "changed" },
    { defer_loading: true },
    { tools: [] },
    { tools: [question, question] },
    { tools: [question, { ...question, name: "request_user_input_async" }] },
    { tools: [namespace] },
  ])
    assert.throws(() => checkToolSnapshots([tools, [{ ...namespace, ...change }, ...dynamic]], "read", "message_user"), material);

  for (const mutate of [
    (t: typeof question) => {
      t.strict = true;
    },
    (t: typeof question) => {
      t.name = "other";
    },
    (t: typeof question) => {
      t.parameters.additionalProperties = true;
    },
    (t: typeof question) => {
      t.parameters.properties.questions.items.required.pop();
    },
    (t: typeof question) => {
      t.parameters.properties.questions.items.properties.id.type = "number";
    },
    (t: typeof question) => {
      t.parameters.properties.questions.items.properties.options.items.properties.description.description = "changed";
    },
    (t: typeof question) => {
      Object.assign(t.parameters.properties.questions.items.properties.header, { enum: ["hidden"] });
    },
  ]) {
    const bad = structuredClone(question);
    mutate(bad);
    assert.throws(() => checkToolSnapshots([[bad, ...dynamic]], "read", "legacy"), material);
    assert.throws(() => checkToolSnapshots([tools, [{ ...namespace, tools: [bad] }, ...dynamic]], "read", "message_user"), material);
  }
});

test("unknown surfaces, profiles and malformed Responses tools never select a fallback", () => {
  for (const invalid of [undefined, null, "", "toString", "future", ["legacy"]]) {
    assert.throws(() => checkModelTools([], "read", invalid as never), material);
    assert.throws(() => checkModelTools([], invalid as never, "legacy"), material);
  }
  for (const malformed of [undefined, null, {}, 7, [], [null], ["request_user_input"]]) {
    assert.throws(() => checkModelTools([malformed], "read", "legacy"), material);
  }
});
