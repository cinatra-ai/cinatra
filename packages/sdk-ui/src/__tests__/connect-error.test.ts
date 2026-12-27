import { describe, it, expect } from "vitest";
// Imported by the public subpath, the way a connector imports it.
import { describeConnectError } from "@cinatra-ai/sdk-ui/connect";

const GUIDANCE = "registered allow-list";

describe("describeConnectError", () => {
  it("appends actionable guidance for LinkedIn-style redirect_uri mismatch", () => {
    const raw = "The redirect_uri does not match the registered value";
    const out = describeConnectError(raw);
    expect(out.startsWith(raw)).toBe(true); // raw message preserved (may name the URI)
    expect(out).toContain(GUIDANCE);
    expect(out).toContain("Authorized redirect URI");
  });

  it("detects the Google-style redirect_uri_mismatch token", () => {
    expect(describeConnectError("Error 400: redirect_uri_mismatch")).toContain(GUIDANCE);
  });

  it("detects a spaced/cased 'Redirect URI ... not allowed' variant", () => {
    expect(describeConnectError("Redirect URI is not in the allow list")).toContain(GUIDANCE);
  });

  it("detects 'redirect URL' / 'callback URL' wording and whitelist phrasing", () => {
    expect(describeConnectError("The redirect URL is not whitelisted")).toContain(GUIDANCE);
    expect(describeConnectError("callback url does not match the registered one")).toContain(GUIDANCE);
  });

  it("passes other provider errors through UNCHANGED (no false-positive guidance)", () => {
    const raw = "Access denied by the user";
    expect(describeConnectError(raw)).toBe(raw);
    const scope = "The requested scope is invalid for this app"; // 'invalid' but no redirect uri
    expect(describeConnectError(scope)).toBe(scope);
  });

  it("falls back to a generic message for empty/missing input", () => {
    expect(describeConnectError(undefined)).toBe("Authorization failed.");
    expect(describeConnectError(null)).toBe("Authorization failed.");
    expect(describeConnectError("   ")).toBe("Authorization failed.");
  });
});
