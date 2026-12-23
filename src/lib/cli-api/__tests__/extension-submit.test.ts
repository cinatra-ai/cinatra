// cinatra#6600: the bounded body read and the answer projection of
// POST /api/cli/extensions/submit.
// red-first-expect: Cannot find
import { beforeEach, describe, expect, it } from "vitest";

type SubmitModule = typeof import("../extension-submit");

// Loaded in beforeEach (not a static import), so the test file still loads
// where the module does not exist yet.
let describeSubmitFailure: SubmitModule["describeSubmitFailure"];
let projectSubmitResult: SubmitModule["projectSubmitResult"];
let readBodyWithinLimit: SubmitModule["readBodyWithinLimit"];

beforeEach(async () => {
  ({ describeSubmitFailure, projectSubmitResult, readBodyWithinLimit } = await import("../extension-submit"));
});

/** A chunked request (no Content-Length) whose body is the given chunks. */
function chunkedRequest(chunks: Uint8Array[]): { request: Request; pulled: () => number } {
  let pulled = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pulled < chunks.length) controller.enqueue(chunks[pulled++]);
      else controller.close();
    },
  });
  const request = new Request("https://inst.example.test/api/cli/extensions/submit", {
    method: "POST",
    body,
    // @ts-expect-error -- Node's fetch needs `duplex` for a streamed body.
    duplex: "half",
  });
  return { request, pulled: () => pulled };
}

describe("readBodyWithinLimit", () => {
  it("counts bytes, not characters: a multibyte body over the limit is refused", async () => {
    // 6 characters, 12 bytes.
    const { request } = chunkedRequest([new TextEncoder().encode("éééééé")]);
    expect(request.headers.get("content-length")).toBeNull();
    expect(await readBodyWithinLimit(request, 8)).toBeNull();
  });

  it("stops reading a chunked body as soon as it passes the limit", async () => {
    const chunk = new Uint8Array(4);
    const { request, pulled } = chunkedRequest(Array.from({ length: 100 }, () => chunk));
    expect(await readBodyWithinLimit(request, 10)).toBeNull();
    expect(pulled()).toBeLessThan(10);
  });

  it("refuses a declared Content-Length over the limit before reading", async () => {
    const request = new Request("https://inst.example.test/x", {
      method: "POST",
      body: "x".repeat(20),
      headers: { "content-length": "20" },
    });
    expect(await readBodyWithinLimit(request, 10)).toBeNull();
  });

  it("returns the bytes of a body within the limit", async () => {
    const { request } = chunkedRequest([new TextEncoder().encode("{\"a\":"), new TextEncoder().encode("1}")]);
    const bytes = await readBodyWithinLimit(request, 100);
    expect(new TextDecoder().decode(bytes!)).toBe("{\"a\":1}");
  });
});

describe("projectSubmitResult", () => {
  it("keeps only the documented fields", () => {
    expect(
      projectSubmitResult({
        submission_id: "s1",
        target_final_identity: "@acme/w@1.0.0",
        status: "pending",
        idempotent_replay: true,
        echoed_authorization: "Basic ZmFrZTpmYWtl",
      }),
    ).toEqual({ submission_id: "s1", target_final_identity: "@acme/w@1.0.0", status: "pending", idempotent_replay: true });
  });

  it("is null for a malformed answer", () => {
    expect(projectSubmitResult(null)).toBeNull();
    expect(projectSubmitResult({ submission_id: 1 })).toBeNull();
  });
});

describe("describeSubmitFailure", () => {
  it("names the class and status only, never the message", () => {
    const err = Object.assign(new Error("refused for Basic ZmFrZTpmYWtl"), { httpStatus: 502 });
    expect(describeSubmitFailure(err)).toEqual({ status: 502, label: "Error (HTTP 502)" });
    expect(describeSubmitFailure(new TypeError("fetch failed Basic ZmFrZTpmYWtl")).label).toBe("TypeError");
  });
});
