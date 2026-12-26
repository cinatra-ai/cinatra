// COMPILE-PROOF — a connector can now build an `LlmProviderAdapter` from the
// sdk-extensions ABI leaf ALONE (llm-providers S4.0, cinatra#1715 PR-0).
//
// The whole point of the S4.0 carve-out: an LLM connector extension may import
// ONLY `@cinatra-ai/sdk-extensions` (+ `@cinatra-ai/sdk-ui`). Before this slice
// the concrete `LlmProviderAdapter` type + its request-assembly/delivery floor
// lived in `@cinatra-ai/llm` (core, connector-unreachable), so a connector
// COULD NOT type an adapter. This file proves the type + its full transitive
// closure now resolve from the neutral leaf via the PUBLIC subpath specifier
// `@cinatra-ai/sdk-extensions/llm-provider-adapter-contract` — NOT a relative
// path, NOT anything from `@cinatra-ai/llm` — so the import mirrors exactly what
// a connector build sees. It participates in the wholesale `tsgo --noEmit`
// typecheck (this is a real `.ts` under src, only `__tests__/fixtures/**` is
// excluded), so the assignment below is a genuine COMPILE proof, not merely
// vitest transpilation (which erases types).
import { describe, expect, expectTypeOf, it } from "vitest";
import { validateLlmAttachmentInput } from "@cinatra-ai/sdk-extensions/llm-provider-adapter-contract";
import { validateLlmAttachmentInput as validateFromProviderContract } from "@cinatra-ai/sdk-extensions/llm-provider-contract";
import type {
  LlmAttachmentInputSurface,
  LlmAttachmentRule,
  LlmProviderAdapter,
  GenerateInput,
  LlmResponse,
  StreamInput,
  UploadFileInput,
  LlmFileReference,
  LlmBatchSubmitInput,
  LlmBatchSubmitResult,
  LlmToolReference,
  LlmToolReduction,
} from "@cinatra-ai/sdk-extensions/llm-provider-adapter-contract";

// A connector-shaped, provider-agnostic adapter typed SOLELY against the leaf.
// If the closure were incomplete (a referenced type still stranded in core),
// this declaration would not compile.
const fixtureAdapter: LlmProviderAdapter = {
  provider: "openai",
  defaultModel: "test-model",
  async generate(input: GenerateInput): Promise<LlmResponse> {
    return {
      text: `echo:${input.prompt}`,
      status: "completed",
      incompleteReason: null,
      rawBody: "{}",
    };
  },
  async stream(input: StreamInput): Promise<void> {
    input.onTextDelta("ok");
    input.onStepEnd(0);
  },
  // Optional members are part of the same closure — exercise a couple so their
  // input/output types are proven leaf-resolvable too.
  async uploadFile(input: UploadFileInput): Promise<LlmFileReference> {
    return { id: `file_${input.filename}`, provider: "openai" };
  },
  async submitBatch(input: LlmBatchSubmitInput): Promise<LlmBatchSubmitResult> {
    return {
      batchId: "batch_1",
      inputFileId: "in_1",
      status: input.requests.length > 0 ? "validating" : "completed",
    };
  },
};

describe("llm-provider-adapter-contract (S4.0 carve-out)", () => {
  it("a connector-importable adapter type resolves from the sdk-extensions leaf", async () => {
    expect(fixtureAdapter.provider).toBe("openai");
    expect(fixtureAdapter.defaultModel).toBe("test-model");

    const res = await fixtureAdapter.generate({
      system: "s",
      prompt: "hello",
    });
    expect(res.text).toBe("echo:hello");
    expect(res.status).toBe("completed");

    const ref = await fixtureAdapter.uploadFile?.({
      content: new Uint8Array([1, 2, 3]),
      filename: "t.txt",
      mimeType: "text/plain",
    });
    expect(ref?.provider).toBe("openai");
  });
});

// The new callback compiles against the public SDK subpath alone. The original
// fixture above intentionally never invokes it: older adapters remain valid.
const removedTools: readonly LlmToolReference[] = [
  { type: "function", name: "lookup" },
  { type: "mcp", serverLabel: "caller-label" },
  { type: "shell" },
  { type: "web_search" },
  { type: "container_skills" },
  { type: "sandbox_execution" },
];
const reduction: LlmToolReduction = { removed: removedTools };
const reducingAdapter: LlmProviderAdapter = {
  ...fixtureAdapter,
  async generate(input) {
    input.onToolsReduced?.(reduction);
    return fixtureAdapter.generate(input);
  },
  async stream(input) {
    input.onToolsReduced?.(reduction);
    await fixtureAdapter.stream(input);
  },
};

// These negative assignments are checked by the real compiler, not Vitest's
// type erasure. The callback contract must not grow a transport payload.
const rejectedReference: LlmToolReference = {
  type: "mcp", serverLabel: "caller-label",
  // @ts-expect-error Tool references cannot carry server addresses.
  serverUrl: "https://example.test/mcp",
};
const rejectedReduction: LlmToolReduction = {
  removed: removedTools,
  // @ts-expect-error No provider-specific reason or diagnostic payload.
  reason: "provider failure",
};
void rejectedReference;
void rejectedReduction;

it("supports optional tool-reduction notification for both generation paths", async () => {
  const observed: LlmToolReduction[] = [];
  await reducingAdapter.generate({
    system: "s", prompt: "hello", onToolsReduced: (event) => observed.push(event),
  });
  const streamInput: StreamInput = {
    system: "s", messages: [],
    onTextDelta: () => {}, onToolCall: () => {}, onToolResult: () => {},
    onStepStart: () => {}, onStepEnd: () => {}, onError: () => {},
  };
  await reducingAdapter.stream({ ...streamInput, onToolsReduced: (event) => observed.push(event) });
  expect(observed).toEqual([reduction, reduction]);
  await reducingAdapter.generate({ system: "s", prompt: "without callback" });
  await reducingAdapter.stream(streamInput);
});

// cinatra#5113 step 5 — the optional `attachmentInput` member and its check.
// The adapter below compiles against the public subpath alone.
// red-first-expect: validateLlmAttachmentInput
const attachmentAdapter: LlmProviderAdapter = {
  ...fixtureAdapter,
  attachmentInput: {
    rules: [
      {
        modelPrefixes: ["made-up-"],
        mimeTypes: ["application/pdf", "image/"],
        maxBytes: 1024,
        nativeKind: "made_up_file",
        cacheTtlMs: 60_000,
        providerFileIdIsUrl: true,
      },
    ],
  },
};
const validRule: LlmAttachmentRule = {
  modelPrefixes: ["m"], mimeTypes: ["text/plain"], maxBytes: 1, nativeKind: "k", cacheTtlMs: 0,
};

describe("the adapter's attachment input member (cinatra#5113)", () => {
  it("is an optional member of the adapter interface", () => {
    expect(fixtureAdapter.attachmentInput).toBeUndefined();
    expectTypeOf<LlmProviderAdapter["attachmentInput"]>().toEqualTypeOf<LlmAttachmentInputSurface | undefined>();
  });

  it("accepts a stated value and answers a frozen copy", () => {
    const checked = validateLlmAttachmentInput(attachmentAdapter.attachmentInput);
    expect(checked).toEqual({ ok: true, value: attachmentAdapter.attachmentInput });
    if (!checked.ok) throw new Error("unreachable");
    expect(checked.value).not.toBe(attachmentAdapter.attachmentInput);
    expect(Object.isFrozen(checked.value.rules[0]?.mimeTypes)).toBe(true);
    expect(validateLlmAttachmentInput({ rules: [] })).toEqual({ ok: true, value: { rules: [] } });
    // providerFileIdIsUrl: false is read as absent.
    const noUrl = validateLlmAttachmentInput({ rules: [{ ...validRule, providerFileIdIsUrl: false }] });
    expect(noUrl.ok && noUrl.value.rules[0]).toEqual(validRule);
  });

  it.each([
    ["not an object", null, "attachmentInput must be an object with a `rules` list"],
    ["no rules list", {}, "attachmentInput.rules must be a list"],
    ["a rule that is not an object", { rules: ["x"] }, "attachmentInput.rules[0] must be an object"],
    ["no model prefixes", { rules: [{ ...validRule, modelPrefixes: [] }] }, "attachmentInput.rules[0].modelPrefixes must be a non-empty list of strings"],
    ["an uppercase prefix", { rules: [{ ...validRule, modelPrefixes: ["GPT"] }] }, 'attachmentInput.rules[0].modelPrefixes: "GPT" must be non-empty and lowercase'],
    ["an empty prefix", { rules: [{ ...validRule, modelPrefixes: [""] }] }, 'attachmentInput.rules[0].modelPrefixes: "" must be non-empty and lowercase'],
    ["no media types", { rules: [{ ...validRule, mimeTypes: [] }] }, "attachmentInput.rules[0].mimeTypes must be a non-empty list of strings"],
    ["a wildcard type", { rules: [{ ...validRule, mimeTypes: ["image/*"] }] }, 'attachmentInput.rules[0].mimeTypes: "image/*" must be a lowercase "type/subtype" or a family "type/"'],
    ["a type with parameters", { rules: [{ ...validRule, mimeTypes: ["text/plain; charset=utf-8"] }] }, 'attachmentInput.rules[0].mimeTypes: "text/plain; charset=utf-8" must be a lowercase "type/subtype" or a family "type/"'],
    ["an uppercase type", { rules: [{ ...validRule, mimeTypes: ["Text/plain"] }] }, 'attachmentInput.rules[0].mimeTypes: "Text/plain" must be a lowercase "type/subtype" or a family "type/"'],
    ["a zero size limit", { rules: [{ ...validRule, maxBytes: 0 }] }, "attachmentInput.rules[0].maxBytes must be a positive whole number"],
    ["a fractional size limit", { rules: [{ ...validRule, maxBytes: 1.5 }] }, "attachmentInput.rules[0].maxBytes must be a positive whole number"],
    ["an empty native kind", { rules: [{ ...validRule, nativeKind: "" }] }, "attachmentInput.rules[0].nativeKind must be a non-empty string"],
    ["a negative cache time", { rules: [{ ...validRule, cacheTtlMs: -1 }] }, "attachmentInput.rules[0].cacheTtlMs must be a whole number, 0 or more"],
    ["a URL flag that is not a boolean", { rules: [{ ...validRule, providerFileIdIsUrl: "yes" }] }, "attachmentInput.rules[0].providerFileIdIsUrl must be true or false when set"],
  ])("refuses %s", (_name, value, problem) => {
    expect(validateLlmAttachmentInput(value)).toEqual({ ok: false, problems: [problem] });
  });

  it("reads a hole in a sparse list as a problem, and a throwing getter as one, never throwing", () => {
    expect(validateLlmAttachmentInput({ rules: [{ ...validRule, modelPrefixes: new Array(1) }] })).toEqual({
      ok: false,
      problems: ["attachmentInput.rules[0].modelPrefixes must be a non-empty list of strings"],
    });
    expect(validateLlmAttachmentInput({ rules: [{ ...validRule, mimeTypes: Object.assign(new Array<string>(3), { 0: "text/plain", 2: "image/" }) }] })).toEqual({
      ok: false,
      problems: ["attachmentInput.rules[0].mimeTypes must be a non-empty list of strings"],
    });
    expect(validateLlmAttachmentInput({ rules: new Array(1) })).toEqual({
      ok: false,
      problems: ["attachmentInput.rules[0] must be an object"],
    });
    const throwing = {
      get rules(): never {
        throw new Error("no rules today");
      },
    };
    expect(validateLlmAttachmentInput(throwing)).toEqual({
      ok: false,
      problems: ["attachmentInput could not be read: no rules today"],
    });
  });

  it("is the same check from both SDK modules", () => {
    expect(validateLlmAttachmentInput).toBe(validateFromProviderContract);
  });

  it("names every problem of every rule, and never throws", () => {
    const checked = validateLlmAttachmentInput({ rules: [validRule, { ...validRule, maxBytes: 0, nativeKind: 3 }] });
    expect(checked).toEqual({
      ok: false,
      problems: [
        "attachmentInput.rules[1].maxBytes must be a positive whole number",
        "attachmentInput.rules[1].nativeKind must be a non-empty string",
      ],
    });
  });
});
