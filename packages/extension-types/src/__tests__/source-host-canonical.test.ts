// cinatra#5070 — one canonical spelling of a recorded source host, and one way to
// compare two of them. Read through the namespace so this file loads wherever the
// names do not exist yet and fails by assertion there.
import { describe, expect, it } from "vitest";

import * as types from "../index";

const api = types as unknown as {
  canonicalSourceHost?: (host: string) => string;
  sameSourceHost?: (a: unknown, b: unknown) => boolean;
};

describe("canonicalSourceHost / sameSourceHost", () => {
  it("lower-cases, and drops the default https port only", () => {
    expect(api.canonicalSourceHost?.("GitHub.COM")).toBe("github.com");
    expect(api.canonicalSourceHost?.("github.com:443")).toBe("github.com");
    expect(api.canonicalSourceHost?.("github.com:8443")).toBe("github.com:8443");
    expect(api.canonicalSourceHost?.("git.example.test:4430")).toBe("git.example.test:4430");
  });

  it("two spellings of one endpoint are the same host; two endpoints are not", () => {
    expect(api.sameSourceHost?.("github.com", "GITHUB.com:443")).toBe(true);
    expect(api.sameSourceHost?.("github.com:8443", "github.com:8443")).toBe(true);
    expect(api.sameSourceHost?.("github.com", "github.com:8443")).toBe(false);
    expect(api.sameSourceHost?.("github.com", undefined)).toBe(false);
  });
});
