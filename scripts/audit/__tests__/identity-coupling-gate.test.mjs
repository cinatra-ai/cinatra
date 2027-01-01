import { describe, it, expect } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  discoverSdkCapabilityValues,
  discoverExtensionIdentities,
  authGuardExtensionRouteFindings,
  capabilityRedeclarationFindings,
  scanCapabilityRedeclarations,
} from "../identity-coupling-gate.mjs";

describe("identity-coupling-gate — SDK capability authority", () => {
  it("discovers the SDK *_CAPABILITY / *_CAPABILITY_ID constants from the real SDK source", () => {
    const values = discoverSdkCapabilityValues();
    // Both naming forms must be picked up (codex finding #2).
    expect(values.get("email-send")).toBe("EMAIL_SEND_CAPABILITY");
    expect(values.get("llm-toolbox")).toBe("LLM_TOOLBOX_CAPABILITY");
    expect(values.get("appointment-schedules")).toBe("APPOINTMENT_SCHEDULES_CAPABILITY_ID");
    // nango-system lives in a SEPARATE contract file — the scan must be tree-wide.
    expect(values.get("nango-system")).toBe("NANGO_SYSTEM_CAPABILITY");
    expect(values.size).toBeGreaterThanOrEqual(15);
  });

  it("no longer discovers the CRM list reader as an SDK capability", () => {
    expect(discoverSdkCapabilityValues().has("crm-list-reader")).toBe(false);
  });

  it("no longer discovers the sender identity id as an SDK capability", () => {
    expect(discoverSdkCapabilityValues().has("email-sender-identities")).toBe(false);
  });
});

describe("identity-coupling-gate — capability re-declaration findings", () => {
  const sdkValues = new Map([
    ["email-send", "EMAIL_SEND_CAPABILITY"],
    ["llm-toolbox", "LLM_TOOLBOX_CAPABILITY"],
    ["appointment-schedules", "APPOINTMENT_SCHEDULES_CAPABILITY_ID"],
  ]);

  it("flags a const re-declaring an SDK capability value", () => {
    const code = `const EMAIL_SEND_CAPABILITY = "email-send";`;
    const f = capabilityRedeclarationFindings("src/lib/x.ts", code, sdkValues);
    expect(f).toHaveLength(1);
    expect(f[0]).toContain("redeclares SDK capability id");
    expect(f[0]).toContain("EMAIL_SEND_CAPABILITY");
  });

  it("flags let/var re-declarations too", () => {
    expect(capabilityRedeclarationFindings("src/x.ts", `let cap = "llm-toolbox";`, sdkValues)).toHaveLength(1);
    expect(capabilityRedeclarationFindings("src/x.ts", `var cap = "appointment-schedules";`, sdkValues)).toHaveLength(1);
  });

  it("flags TS-annotated and single-quoted re-declarations (broadened matcher)", () => {
    // const X: string = 'email-send' and double/single quote variants.
    expect(capabilityRedeclarationFindings("src/x.ts", `const X: string = "email-send";`, sdkValues)).toHaveLength(1);
    expect(capabilityRedeclarationFindings("src/x.ts", `const X = 'email-send';`, sdkValues)).toHaveLength(1);
    expect(capabilityRedeclarationFindings("src/x.ts", `let Y: Capability = 'llm-toolbox';`, sdkValues)).toHaveLength(1);
  });

  it("flags direct-literal register/resolveCapabilityProvider(s) calls (both quote styles)", () => {
    expect(
      capabilityRedeclarationFindings("src/x.ts", `registerCapabilityProvider("email-send", p);`, sdkValues),
    ).toHaveLength(1);
    expect(
      capabilityRedeclarationFindings("src/x.ts", `resolveCapabilityProviders("llm-toolbox");`, sdkValues),
    ).toHaveLength(1);
    expect(
      capabilityRedeclarationFindings("src/x.ts", `registerCapabilityProvider('email-send', p);`, sdkValues),
    ).toHaveLength(1);
  });

  it("does NOT flag importing the SDK constant (the sanctioned form)", () => {
    const code = `import { EMAIL_SEND_CAPABILITY } from "@cinatra-ai/sdk-extensions";\nresolveCapabilityProviders(EMAIL_SEND_CAPABILITY);`;
    expect(capabilityRedeclarationFindings("src/lib/email-send-providers.ts", code, sdkValues)).toEqual([]);
  });

  it("does NOT flag a host-owned id that is not an SDK capability value", () => {
    // @cinatra-ai/host:* services and host-local capabilities (e.g. blog-connector)
    // are not SDK-owned constants — never flagged.
    const code = `registerCapabilityProvider("blog-connector", p);\nresolveCapabilityProviders("@cinatra-ai/host:email-routing");`;
    expect(capabilityRedeclarationFindings("src/lib/register-blog-providers.ts", code, sdkValues)).toEqual([]);
  });

  it("the REAL host src/ tree re-declares NONE of the SDK capability ids (end-state — actual tree scan)", () => {
    // The gate's own scan over the real src/ tree, so a regression fails as a unit test too.
    const real = discoverSdkCapabilityValues();
    expect(real.size).toBeGreaterThanOrEqual(15);
    const findings = scanCapabilityRedeclarations(real);
    expect(findings, findings.join("\n")).toEqual([]);
  });

  it("reads a route or page file under src/app in a folder named test; a real test there is still left out (cinatra#5363)", () => {
    const root = mkdtempSync(join(tmpdir(), "identity-gate-app-test-folder-"));
    try {
      const dir = join(root, "src/app/settings/probe/test");
      for (const sub of ["__tests__", "../__stubs__", "../__fixtures__"]) mkdirSync(join(dir, sub), { recursive: true });
      const code = `const EMAIL_SEND_CAPABILITY = "email-send";\n`;
      const names = ["route.ts", "page.tsx", "x.test.ts", "__tests__/route.ts", "page.mts", "../__stubs__/route.ts", "../__fixtures__/route.ts"];
      for (const name of names) writeFileSync(join(dir, name), code);
      const findings = scanCapabilityRedeclarations(sdkValues, root);
      expect(findings).toHaveLength(2);
      expect(findings[0]).toContain("src/app/settings/probe/test/page.tsx");
      expect(findings[1]).toContain("src/app/settings/probe/test/route.ts");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    ["dist", true],
    ["vendor", true],
    ["node_modules", false],
    [".next", false],
  ])("walks the folder src/app/%s for its entry files only (route read: %s)", (name, read) => {
    const root = mkdtempSync(join(tmpdir(), "identity-gate-app-walk-"));
    try {
      mkdirSync(join(root, "src/app", name), { recursive: true });
      const code = `const EMAIL_SEND_CAPABILITY = "email-send";\n`;
      for (const file of ["route.ts", "helper.ts"]) writeFileSync(join(root, "src/app", name, file), code);
      const findings = scanCapabilityRedeclarations(sdkValues, root);
      expect(findings).toHaveLength(read ? 1 : 0);
      if (read) expect(findings[0]).toContain(`src/app/${name}/route.ts`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("identity-coupling-gate — auth-route-guard per-extension exemptions", () => {
  const identities = {
    shortNames: new Set(["wordpress-mcp-connector", "nango-connector", "openai-connector"]),
    packageIds: new Set([
      "@cinatra-ai/wordpress-mcp-connector",
      "@cinatra-ai/nango-connector",
      "@cinatra-ai/openai-connector",
    ]),
  };

  it("does NOT flag host route literals that merely share a prefix with an extension (exact-segment match)", () => {
    // /api/wordpress/bundle.js and /api/nango/webhook are HOST routes; the
    // segments "wordpress" / "nango" are not the extension SHORT-NAMES
    // (wordpress-mcp-connector / nango-connector). Codex finding #3.
    const guard = `
      const PUBLIC_PATH_PREFIXES = ["/api/nango/webhook", "/api/auth"];
      const PUBLIC_EXACT_PATHS = ["/api/wordpress/bundle.js", "/favicon.ico"];
    `;
    expect(authGuardExtensionRouteFindings(guard, identities)).toEqual([]);
  });

  it("FLAGS a literal whose path segment EXACTLY equals an extension short-name", () => {
    const guard = `const PUBLIC_PATH_PREFIXES = ["/api/agents/openai-connector/stream"];`;
    const f = authGuardExtensionRouteFindings(guard, identities);
    expect(f).toHaveLength(1);
    expect(f[0]).toContain("openai-connector");
    expect(f[0]).toContain("real extension short-name");
  });

  it("FLAGS a literal embedding an extension package id", () => {
    const guard = `const X = ["@cinatra-ai/nango-connector:webhook"];`;
    const f = authGuardExtensionRouteFindings(guard, identities);
    expect(f.some((x) => x.includes("@cinatra-ai/nango-connector"))).toBe(true);
  });

  it("FLAGS a no-substitution template-literal route naming an extension (codex finding)", () => {
    const guard = "const X = [`/api/agents/openai-connector/stream`];";
    const f = authGuardExtensionRouteFindings(guard, identities);
    expect(f.some((x) => x.includes("openai-connector"))).toBe(true);
  });

  it("does NOT extract a DYNAMIC template literal (a ${...} route cannot be a hand-pinned exemption)", () => {
    const guard = "const X = [`/api/agents/${slug}/stream`];";
    expect(authGuardExtensionRouteFindings(guard, identities)).toEqual([]);
  });

  it("ignores commented-out dangerous literals (comment-stripped)", () => {
    const guard = `// const PUBLIC = ["/api/openai-connector"];\nconst PUBLIC_EXACT_PATHS = ["/favicon.ico"];`;
    expect(authGuardExtensionRouteFindings(guard, identities)).toEqual([]);
  });

  it("the REAL extension identity discovery returns a populated set (fail-closed sanity)", () => {
    const id = discoverExtensionIdentities();
    expect(id.shortNames.size).toBeGreaterThan(0);
    expect(id.packageIds.size).toBeGreaterThan(0);
  });
});
