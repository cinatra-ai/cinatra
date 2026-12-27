import { describe, it, expect, vi, beforeEach } from "vitest";

// The self-MCP handler cache is keyed on the extension control-plane generation
// (#310): it rebuilds the host primitive map iff the generation it was built at
// differs from the current generation. We prove that by counting how many times
// the (mocked) `buildHostSelfPrimitiveHandlers` is invoked across calls, bumping
// the generation between them.

const buildSpy = vi.fn<() => void | Promise<void>>();

// Mock the heavy MCP server module — we only need the build function + a no-op
// AsyncLocalStorage-shaped request-context store + the delegated-chat allowlist so
// `callHostPrimitive` runs without pulling the real transport.
vi.mock("@/lib/mcp-server", () => ({
  buildHostSelfPrimitiveHandlers: async () => {
    await buildSpy();
    // A map with one always-allowed primitive that echoes its input. The map
    // now holds `{ handler, delegatedChat }` per name (cinatra#2771): the
    // typed delegated-chat declaration travels WITH the handler so a
    // delegated-restricted self-invocation can apply the same narrow-only rule
    // the live transport applies at registration. Undeclared here — neutral.
    return new Map<string, { handler: (...args: unknown[]) => unknown; planned: unknown }>([
      [
        "echo_primitive",
        {
          // `answer` is the tool's whole answer; anything else comes back as its data.
          handler: (input: unknown) => (input as { answer?: unknown }).answer ?? ({ structuredContent: input }),
          // cinatra#2817 slice 1 — the capture carries the PLANNED identity, so
          // this stub carries one too: the self-invoker reads the class off the
          // planned entry rather than off a bare declaration field.
          planned: {
            name: "echo_primitive",
            registeredName: "echo_primitive",
            order: 0,
            declaredClass: undefined,
            ownerPackage: "@cinatra-ai/host",
            resolvedVersion: "2817.1.0",
            capabilityKey: null,
            dispatchTarget: {
              kind: "host",
              packageName: "@cinatra-ai/host",
              version: "2817.1.0",
              name: "echo_primitive",
            },
            identityFailure: null,
            reserved: false,
          },
        },
      ],
    ]);
  },
}));

vi.mock("@cinatra-ai/mcp-server", () => ({
  mcpRequestContextStorage: {
    getStore: () => undefined,
    run: (_ctx: unknown, fn: () => unknown) => fn(),
  },
}));

// Boundary always allows for this test (we're testing cache keying, not authz).
vi.mock("@/lib/authz/mcp-boundary", () => ({
  enforceMcpBoundary: async () => ({ allowed: true }),
}));

import { callHostPrimitive, readDeclaredStepOf, __resetHostSelfPrimitiveHandlers } from "@/lib/extension-self-mcp";
import {
  bumpActivationGeneration,
  __resetActivationGenerationForTests,
} from "@/lib/extension-activation-generation";

beforeEach(() => {
  buildSpy.mockReset();
  __resetHostSelfPrimitiveHandlers();
  __resetActivationGenerationForTests();
});

// red-first-expect: instead of rejecting
describe("callHostPrimitive with a tool that answers with an error", () => {
  const content = [{ type: "text", text: "The mail service refused the message." }];

  it("throws the words of an error that carries no data", async () => {
    await expect(callHostPrimitive("echo_primitive", { answer: { isError: true, content } })).rejects.toThrow(
      "The mail service refused the message.",
    );
  });

  it("throws every readable text of the error", async () => {
    const parts = [{ type: "text", text: "" }, { type: "text", text: "Delivery refused" }, { type: "text", text: "Recipient blocked" }];
    await expect(callHostPrimitive("echo_primitive", { answer: { isError: true, content: parts } })).rejects.toThrow(
      "Delivery refused\nRecipient blocked",
    );
  });

  it.each([["no words", []], ["blank words", [{ type: "text", text: " " }]]])("throws also when the error has %s", async (_name, parts) => {
    await expect(callHostPrimitive("echo_primitive", { answer: { isError: true, content: parts } })).rejects.toThrow(
      "the tool answered with an error",
    );
  });

  it("returns the data of an error that carries data, as before", async () => {
    const structuredContent = { error: "refused" };
    await expect(
      callHostPrimitive("echo_primitive", { answer: { isError: true, content, structuredContent } }),
    ).resolves.toEqual(structuredContent);
  });

  it("returns the words of an answer that is no error, as before", async () => {
    await expect(callHostPrimitive("echo_primitive", { answer: { content } })).resolves.toBe(content[0]!.text);
  });
});

describe("self-MCP handler cache keyed by control-plane generation", () => {
  it("builds the handler map ONCE while the generation is unchanged", async () => {
    await callHostPrimitive("echo_primitive", { a: 1 });
    await callHostPrimitive("echo_primitive", { a: 2 });
    await callHostPrimitive("echo_primitive", { a: 3 });
    expect(buildSpy).toHaveBeenCalledTimes(1);
  });

  it("REBUILDS the handler map after the generation is bumped (a lifecycle transition)", async () => {
    await callHostPrimitive("echo_primitive", { a: 1 });
    expect(buildSpy).toHaveBeenCalledTimes(1);

    // A lifecycle transition (e.g. an activate) bumps the generation.
    bumpActivationGeneration("activate", "@cinatra-ai/foo");

    await callHostPrimitive("echo_primitive", { a: 2 });
    expect(buildSpy).toHaveBeenCalledTimes(2);

    // No further transition → no further rebuild.
    await callHostPrimitive("echo_primitive", { a: 3 });
    expect(buildSpy).toHaveBeenCalledTimes(2);
  });

  it("returns the primitive's structuredContent through the cached handler", async () => {
    const out = await callHostPrimitive("echo_primitive", { hello: "world" });
    expect(out).toEqual({ hello: "world" });
  });

  it("does not keep a failed build: the next caller builds again, and that build is kept", async () => {
    buildSpy.mockRejectedValueOnce(new Error("the pass failed under test"));
    await expect(callHostPrimitive("echo_primitive", { a: 1 })).rejects.toThrow("the pass failed under test");
    await expect(callHostPrimitive("echo_primitive", { a: 2 })).resolves.toEqual({ a: 2 });
    await expect(callHostPrimitive("echo_primitive", { a: 3 })).resolves.toEqual({ a: 3 });
    expect(buildSpy).toHaveBeenCalledTimes(2);
  });

  it("shares one build between callers at the same time, when it fails and when it is built again", async () => {
    buildSpy.mockRejectedValueOnce(new Error("the pass failed under test"));
    // This reader asks for the map before its first await, so both ask at the same time.
    const both = () => Promise.allSettled([readDeclaredStepOf("echo_primitive"), readDeclaredStepOf("echo_primitive")]);
    expect((await both()).map((r) => r.status)).toEqual(["rejected", "rejected"]);
    expect(buildSpy).toHaveBeenCalledTimes(1);
    expect((await both()).map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
    expect(buildSpy).toHaveBeenCalledTimes(2);
  });

  it("a build of an older generation that fails late neither refuses its caller nor drops the current build", async () => {
    let failOld!: (error: Error) => void;
    buildSpy.mockImplementationOnce(() => new Promise<void>((_, reject) => { failOld = reject; }));
    const early = callHostPrimitive("echo_primitive", { a: 1 });
    await vi.waitFor(() => expect(buildSpy).toHaveBeenCalledTimes(1));
    bumpActivationGeneration("activate", "@cinatra-ai/foo");
    await callHostPrimitive("echo_primitive", { a: 2 });
    failOld(new Error("the pass failed under test"));
    await expect(early).resolves.toEqual({ a: 1 });
    await callHostPrimitive("echo_primitive", { a: 3 });
    expect(buildSpy).toHaveBeenCalledTimes(2);
  });
});
