import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, it, expect } from "vitest";

// Held in a variable so that the file also loads where the subpath is not
// declared, and each test then fails on the assertion that names it.
const SUBPATH = "@cinatra-ai/sdk-ui/connect";

// Imported by the public subpath, the way a connector imports it.
async function connect(): Promise<typeof import("@cinatra-ai/sdk-ui/connect")> {
  const manifest = fileURLToPath(new URL("../../package.json", import.meta.url));
  const { exports } = JSON.parse(readFileSync(manifest, "utf8")) as { exports: Record<string, string> };
  expect(Object.keys(exports)).toContain("./connect");
  return import(/* @vite-ignore */ SUBPATH);
}

const GUIDANCE = "registered allow-list";

describe("describeConnectError", () => {
  it("appends actionable guidance for LinkedIn-style redirect_uri mismatch", async () => {
    const { describeConnectError } = await connect();
    const raw = "The redirect_uri does not match the registered value";
    const out = describeConnectError(raw);
    expect(out.startsWith(raw)).toBe(true); // raw message preserved (may name the URI)
    expect(out).toContain(GUIDANCE);
    expect(out).toContain("Authorized redirect URI");
  });

  it("detects the Google-style redirect_uri_mismatch token", async () => {
    const { describeConnectError } = await connect();
    expect(describeConnectError("Error 400: redirect_uri_mismatch")).toContain(GUIDANCE);
  });

  it("detects a spaced/cased 'Redirect URI ... not allowed' variant", async () => {
    const { describeConnectError } = await connect();
    expect(describeConnectError("Redirect URI is not in the allow list")).toContain(GUIDANCE);
  });

  it("detects 'redirect URL' / 'callback URL' wording and whitelist phrasing", async () => {
    const { describeConnectError } = await connect();
    expect(describeConnectError("The redirect URL is not whitelisted")).toContain(GUIDANCE);
    expect(describeConnectError("callback url does not match the registered one")).toContain(GUIDANCE);
  });

  it("passes other provider errors through UNCHANGED (no false-positive guidance)", async () => {
    const { describeConnectError } = await connect();
    const raw = "Access denied by the user";
    expect(describeConnectError(raw)).toBe(raw);
    const scope = "The requested scope is invalid for this app"; // 'invalid' but no redirect uri
    expect(describeConnectError(scope)).toBe(scope);
  });

  it("falls back to a generic message for empty/missing input", async () => {
    const { describeConnectError } = await connect();
    expect(describeConnectError(undefined)).toBe("Authorization failed.");
    expect(describeConnectError(null)).toBe("Authorization failed.");
    expect(describeConnectError("   ")).toBe("Authorization failed.");
  });
});

describe("the connect surfaces of ./connect", () => {
  it("exports the connect button and the two connect cards", async () => {
    const surface: Record<string, unknown> = await connect();
    for (const name of ["UserConnectButton", "UserConnectCard", "ManagedApiCard"]) {
      expect(typeof surface[name], name).toBe("function");
    }
  });
});
