import { describe, it, expect } from "vitest";

import {
  BridgeUrlError,
  isUrlHostListed,
  stripBrackets,
  validateAddress,
  validateExternalUrl,
} from "../_url-validation";

describe("validateExternalUrl — scheme allowlist", () => {
  it("accepts https://", () => {
    expect(() => validateExternalUrl("https://example.com/foo")).not.toThrow();
  });

  it.each([
    ["http://example.com/", "BRIDGE-URL-SCHEME-NOT-ALLOWED"],
    ["file:///etc/passwd", "BRIDGE-URL-SCHEME-NOT-ALLOWED"],
    ["data:text/plain,abc", "BRIDGE-URL-SCHEME-NOT-ALLOWED"],
    ["ftp://example.com/", "BRIDGE-URL-SCHEME-NOT-ALLOWED"],
    ["gopher://example.com/", "BRIDGE-URL-SCHEME-NOT-ALLOWED"],
    ["blob:https://example.com/x", "BRIDGE-URL-SCHEME-NOT-ALLOWED"],
  ])("rejects non-https scheme %s", (rawUrl, expectedCode) => {
    let caught: unknown;
    try {
      validateExternalUrl(rawUrl);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(BridgeUrlError);
    expect((caught as BridgeUrlError).code).toBe(expectedCode);
  });

  it("rejects unparseable URL", () => {
    expect(() => validateExternalUrl("not a url")).toThrow(BridgeUrlError);
  });
});

describe("validateExternalUrl — hostname blocklist", () => {
  it.each([
    "https://localhost/",
    "https://Localhost/",
    "https://LOCALHOST/",
    "https://localhost.localdomain/",
    "https://metadata.google.internal/",
    "https://metadata.aws/",
    "https://metadata.azure.com/",
  ])("rejects blocked hostname %s", (rawUrl) => {
    let caught: unknown;
    try {
      validateExternalUrl(rawUrl);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(BridgeUrlError);
    expect((caught as BridgeUrlError).code).toBe("BRIDGE-URL-HOST-BLOCKED");
  });
});

describe("validateExternalUrl — IPv4 literal rejection (upfront, no DNS)", () => {
  it.each([
    "https://0.0.0.0/",
    "https://127.0.0.1/",
    "https://127.255.255.255/",
    "https://10.0.0.1/",
    "https://10.255.255.255/",
    "https://100.64.0.1/",
    "https://169.254.169.254/",
    "https://172.16.0.1/",
    "https://172.31.255.255/",
    "https://192.0.0.1/",
    "https://192.168.1.1/",
    "https://198.18.0.1/",
    "https://224.0.0.1/",
    "https://240.0.0.1/",
  ])("rejects IPv4 literal in blocked range %s", (rawUrl) => {
    let caught: unknown;
    try {
      validateExternalUrl(rawUrl);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(BridgeUrlError);
    expect((caught as BridgeUrlError).code).toBe("BRIDGE-URL-HOST-BLOCKED");
  });

  it("accepts public IPv4 literal", () => {
    expect(() => validateExternalUrl("https://8.8.8.8/")).not.toThrow();
  });
});

describe("validateExternalUrl — IPv6 literal rejection", () => {
  // These literals must reject WITHOUT any DNS lookup — the upfront
  // bracket-stripping + net.isIP + validateAddress path is the only enforcement
  // hook for IP literals (Node may skip DNS at connect time).
  it.each([
    "https://[::1]/",
    "https://[::]/",
    "https://[fc00::1]/",
    "https://[fdab::1]/",
    "https://[fe80::1]/",
    "https://[ff00::1]/",
    "https://[64:ff9b::1]/",
    "https://[100::1]/",
    "https://[2001:db8::1]/",
    "https://[2001::1]/",
    // 6to4-encoded loopback: 2002:7f00:0001::  (7f00:0001 == 127.0.0.1)
    "https://[2002:7f00:0001::]/",
    // IPv4-mapped IPv6 — loopback embedded
    "https://[::ffff:127.0.0.1]/",
    "https://[::ffff:169.254.169.254]/",
  ])("rejects IPv6 literal in blocked range %s", (rawUrl) => {
    let caught: unknown;
    try {
      validateExternalUrl(rawUrl);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(BridgeUrlError);
    expect((caught as BridgeUrlError).code).toBe("BRIDGE-URL-HOST-BLOCKED");
  });

  it("accepts public IPv6 literal (Google DNS)", () => {
    expect(() => validateExternalUrl("https://[2001:4860:4860::8888]/"))
      .not.toThrow();
  });
});

describe("validateAddress — IPv4-mapped IPv6 unmaps and re-checks", () => {
  it("rejects ::ffff:127.0.0.1 via IPv4-mapped path", () => {
    expect(validateAddress("::ffff:127.0.0.1", 6)).toBe(false);
  });
  it("rejects ::ffff:7f00:1 (URL-canonicalized form)", () => {
    expect(validateAddress("::ffff:7f00:1", 6)).toBe(false);
  });
  it("rejects ::ffff:10.0.0.1", () => {
    expect(validateAddress("::ffff:10.0.0.1", 6)).toBe(false);
  });
  it("accepts ::ffff:8.8.8.8 (public IPv4 via mapped)", () => {
    expect(validateAddress("::ffff:8.8.8.8", 6)).toBe(true);
  });
});

describe("validateAddress — 6to4 embedded IPv4 re-checks", () => {
  it("rejects 2002:7f00:0001:: (encoded 127.0.0.1)", () => {
    expect(validateAddress("2002:7f00:0001::", 6)).toBe(false);
  });
  it("rejects 2002:0a00:0001:: (encoded 10.0.0.1)", () => {
    expect(validateAddress("2002:0a00:0001::", 6)).toBe(false);
  });
  // 2002::/16 itself is in the blocked IPv6 set, so any 6to4 address is blocked.
  // The embedded-IPv4 check is defense-in-depth.
  it("blocks all 6to4 by prefix even with public embedded IPv4", () => {
    expect(validateAddress("2002:0808:0808::", 6)).toBe(false);
  });
});

describe("stripBrackets", () => {
  it.each([
    ["[::1]", "::1"],
    ["[fc00::1]", "fc00::1"],
    ["::1", "::1"],
    ["example.com", "example.com"],
    ["[]", ""],
    ["[", "["],
  ])("normalizes %s → %s", (input, expected) => {
    expect(stripBrackets(input)).toBe(expected);
  });
});

// cinatra#5113: the hosts are the ones an adapter states; core holds no list.
// Made-up hosts only. Before the change the comparison does not exist yet:
// red-first-expect: isUrlHostListed) is not a function
describe("isUrlHostListed (exact host comparison over stated hosts)", () => {
  const STATED = new Set([
    "media.example.com",
    "www.media.example.com",
    "md.example",
    "xn--mdia-bpa.example",
    "Upper.Example.com",
  ]);

  it.each([
    "https://media.example.com/watch?v=abc",
    "https://www.media.example.com/watch?v=abc",
    "https://md.example/abc",
    // The parser lowercases the URL's host name.
    "https://MEDIA.Example.COM/watch?v=abc",
    // An internationalised host is compared in its ASCII form.
    "https://média.example/abc",
  ])("matches %s", (rawUrl) => {
    expect(isUrlHostListed(rawUrl, STATED)).toBe(true);
  });

  it.each([
    "https://media.example.com.evil.example/x",
    "https://evil.example/media.example.com/x",
    "https://fake-media.example.com/x",
    "https://sub.media.example.com/x",
    "https://media.example.com./x",
    // A stated entry that is not lowercase never matches (fail closed).
    "https://upper.example.com/x",
    "not a url",
  ])("does not match %s", (rawUrl) => {
    expect(isUrlHostListed(rawUrl, STATED)).toBe(false);
  });

  it("matches nothing when the adapter states no host", () => {
    expect(isUrlHostListed("https://media.example.com/x", new Set())).toBe(false);
  });
});
