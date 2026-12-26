// cinatra#5113 — a provider adapter can state the media types and URL hosts it
// accepts, through the optional `mediaInput` member.
//
// The assignments below are compile proofs (`pnpm typecheck` compiles this file):
// an adapter without the member is still an `LlmProviderAdapter`, and one with it
// needs nothing but the public subpath a connector build sees. The source reading
// proves the member is on the adapter interface at test time, where types are
// erased.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, expectTypeOf, it } from "vitest";
import type {
  GenerateInput,
  LlmMediaInputSurface,
  LlmProvider,
  LlmProviderAdapter,
  LlmResponse,
  StreamInput,
} from "@cinatra-ai/sdk-extensions/llm-provider-adapter-contract";

// The provider id union is closed; the member under test does not depend on
// which provider states it, so a made-up id stands in.
const MADE_UP_PROVIDER = "made-up-provider" as unknown as LlmProvider;

const withoutMediaInput: LlmProviderAdapter = {
  provider: MADE_UP_PROVIDER,
  defaultModel: "made-up-model",
  async generate(input: GenerateInput): Promise<LlmResponse> {
    return { text: `echo:${input.prompt}`, status: "completed", incompleteReason: null, rawBody: "{}" };
  },
  async stream(input: StreamInput): Promise<void> {
    input.onStepEnd(0);
  },
};

const withMediaInput: LlmProviderAdapter = {
  ...withoutMediaInput,
  mediaInput: {
    mimeTypes: ["audio/mpeg", "video/mp4"],
    urlHosts: ["media.example.com", "www.media.example.com"],
  },
};

const byFileOnly: LlmMediaInputSurface = { mimeTypes: ["audio/wav"] };

describe("the adapter's media input member (cinatra#5113)", () => {
  // red-first-expect: to match /readonly mediaInput
  it("is an optional member of the adapter interface", () => {
    const source = readFileSync(resolve(__dirname, "../llm-provider-adapter-contract.ts"), "utf8");
    const start = source.indexOf("export interface LlmProviderAdapter {");
    const adapterInterface = source.slice(start, source.indexOf("\n}\n", start));
    expect(adapterInterface).toMatch(/readonly mediaInput\?: LlmMediaInputSurface;/);
  });

  it("an adapter without it is unchanged, and one with it carries plain lists", () => {
    expect(withoutMediaInput.mediaInput).toBeUndefined();
    expect(withMediaInput.mediaInput).toEqual({
      mimeTypes: ["audio/mpeg", "video/mp4"],
      urlHosts: ["media.example.com", "www.media.example.com"],
    });
  });

  it("the URL hosts are optional; the media types are required once the member is set", () => {
    expect(byFileOnly.urlHosts).toBeUndefined();
    expectTypeOf<LlmMediaInputSurface["mimeTypes"]>().toEqualTypeOf<readonly string[]>();
    expectTypeOf<LlmMediaInputSurface["urlHosts"]>().toEqualTypeOf<readonly string[] | undefined>();
    expectTypeOf<LlmProviderAdapter["mediaInput"]>().toEqualTypeOf<LlmMediaInputSurface | undefined>();
  });
});
