// What the three provider connectors core pins state as their attachment input
// (`LlmProviderAdapter.attachmentInput`, cinatra#5113). Core holds no
// attachment rule of its own and names no extension in its tests (the core
// pack-pin check), so core's tests decide with these records of the stated
// values. That each connector's adapter states exactly its record is proven by
// the connector's own `attachment-input-statement` test, which core's CI runs on
// the pinned package (the extension suites).
import type { LlmAttachmentInputSurface } from "@cinatra-ai/sdk-extensions/llm-provider-adapter-contract";

export type StatedProvider = "openai" | "anthropic" | "gemini";

export const STATED_PROVIDERS: readonly StatedProvider[] = ["openai", "anthropic", "gemini"];

const MB = 1024 * 1024;
const COMMON_DOC = ["application/pdf", "text/plain", "text/markdown", "text/csv", "application/json"];

const STATEMENTS: Record<StatedProvider, LlmAttachmentInputSurface> = {
  openai: {
    rules: [
      {
        modelPrefixes: ["gpt-5", "gpt-4o"],
        mimeTypes: [...COMMON_DOC, "image/"],
        maxBytes: 32 * MB,
        nativeKind: "openai_input_file",
        cacheTtlMs: 6 * 60 * 60 * 1000,
      },
    ],
  },
  anthropic: {
    rules: [
      {
        modelPrefixes: ["claude"],
        mimeTypes: [...COMMON_DOC, "image/"],
        maxBytes: 32 * MB,
        nativeKind: "anthropic_document",
        cacheTtlMs: 6 * 60 * 60 * 1000,
      },
    ],
  },
  gemini: {
    rules: [
      {
        modelPrefixes: ["gemini"],
        mimeTypes: [...COMMON_DOC, "image/", "audio/", "video/"],
        maxBytes: 100 * MB,
        nativeKind: "gemini_file_data",
        cacheTtlMs: 47 * 60 * 60 * 1000,
        providerFileIdIsUrl: true,
      },
    ],
  },
};

/** The attachment input the provider's connector states (a record of it). */
export function statedAttachmentInput(provider: StatedProvider): LlmAttachmentInputSurface {
  return STATEMENTS[provider];
}
