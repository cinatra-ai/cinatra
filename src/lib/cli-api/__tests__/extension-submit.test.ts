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
let parseSubmitBody: SubmitModule["parseSubmitBody"];

beforeEach(async () => {
  ({ describeSubmitFailure, parseSubmitBody, projectSubmitResult, readBodyWithinLimit } = await import("../extension-submit"));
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

const BODY = {
  namespace: "@acme",
  extension_name: "w",
  version: "1.0.0",
  artifact_digest_sha256: "a".repeat(64),
  artifact_size_bytes: 3,
  tarball_base64: "eHl6",
};

describe("parseSubmitBody: deps", () => {
  it("passes a list of needed extensions on unchanged, also an empty one", () => {
    for (const deps of [["@acme/a@1.0.0", "@other/b@2.0.0-rc.1"], [], Array.from({ length: 32 }, () => "x".repeat(512))]) {
      const parsed = parseSubmitBody({ ...BODY, deps });
      expect(parsed.ok && parsed.input.deps).toEqual(deps);
    }
  });

  it("adds no deps field when none was sent, and forwards no other field", () => {
    const parsed = parseSubmitBody({ ...BODY, source_identity_token: "t", extra: 1 });
    expect(parsed.ok && Object.keys(parsed.input).sort()).toEqual(Object.keys(BODY).sort());
  });

  it.each([
    ["a string", "@acme/a@1.0.0"],
    ["null", null],
    ["an object", {}],
    ["a non-string entry", ["@acme/a@1.0.0", 1]],
    ["33 entries", Array.from({ length: 33 }, () => "@acme/a@1.0.0")],
    ["an entry of 513 characters", ["x".repeat(513)]],
  ])("refuses %s", (_label, deps) => {
    expect(parseSubmitBody({ ...BODY, deps })).toEqual({
      ok: false,
      error: "`deps` must be an array of at most 32 strings of at most 512 characters each when supplied.",
    });
  });
});

describe("projectSubmitResult: notices", () => {
  const RAW = { submission_id: "s1", target_final_identity: "@acme/w@1.0.0", status: "pending" };

  it("passes on code and message only", () => {
    const result = projectSubmitResult({
      ...RAW,
      notices: [{ code: "lower_than_published", message: "Version 1.0.0 is lower.", echoed: "Basic ZmFrZTpmYWtl" }],
    });
    expect(result?.notices).toEqual([{ code: "lower_than_published", message: "Version 1.0.0 is lower." }]);
  });

  it("is absent when the answer has none, or none that is well formed", () => {
    for (const notices of [undefined, null, "text", [], ["text"], [null], [{ code: "c" }], [{ code: 1, message: "m" }]]) {
      expect(projectSubmitResult({ ...RAW, notices })).not.toHaveProperty("notices");
    }
  });

  it("writes out control and format characters and bounds length and count", () => {
    const result = projectSubmitResult({
      ...RAW,
      notices: [
        { code: "c", message: "a\u001b[31m\u202eb\nc" },
        ...Array.from({ length: 40 }, () => ({ code: "x".repeat(100), message: "y".repeat(2000) })),
      ],
    });
    expect(result?.notices).toHaveLength(16);
    expect(result?.notices?.[0].message).toBe("a\\u001b[31m\\u202eb\\u000ac");
    expect(result?.notices?.[1]).toEqual({ code: "x".repeat(64), message: "y".repeat(1000) });
  });
});

describe("describeSubmitFailure", () => {
  it("names the class and status only, never the message", () => {
    const err = Object.assign(new Error("refused for Basic ZmFrZTpmYWtl"), { httpStatus: 502 });
    expect(describeSubmitFailure(err)).toEqual({ status: 502, label: "Error (HTTP 502)" });
    expect(describeSubmitFailure(new TypeError("fetch failed Basic ZmFrZTpmYWtl")).label).toBe("TypeError");
  });
});
