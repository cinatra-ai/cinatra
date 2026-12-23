import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A connector installed while the app runs keeps the logo it declares: a
// package-relative ".svg", read from its verified package through the reader the
// manifest generator uses. Anything that reader refuses is no logo.
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  readInstalledExtensionsByPackageName: vi.fn(async () => [
    {
      id: "iext_1",
      status: "active",
      organizationId: null,
      ownerId: null,
      ownerLevel: "workspace",
      isDefault: true,
    },
  ]),
}));

import { resolveRuntimeConnectorCardRecord } from "@/lib/extension-install-resolution";
import type { ActorContext } from "@/lib/authz/actor-context";
import type { InstallTrustAnchor } from "@/lib/extension-package-store";
import type { PackageStoreRecord } from "@cinatra-ai/sdk-extensions";

const PACKAGE = "@acme/made-up-connector";
const CLEAN = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M0 0h24v24H0z"/></svg>';

const actor = {
  principalType: "HumanUser",
  principalId: "user-1",
  platformRole: "platform_admin",
  authSource: "session",
  policyVersion: "1",
} as unknown as ActorContext;

let root: string;
let storeDir: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "declared-logo-"));
  storeDir = path.join(root, "package");
  mkdirSync(path.join(storeDir, "cinatra"), { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

async function card(logo: unknown, integrityVerified = true) {
  writeFileSync(
    path.join(storeDir, "package.json"),
    JSON.stringify({ name: PACKAGE, cinatra: { displayName: "Made Up", logo } }),
  );
  return resolveRuntimeConnectorCardRecord(PACKAGE, actor, {
    resolveTrustAnchor: async () =>
      ({
        integrity: "sha512-x",
        contentHash: "c1",
        registryUrl: null,
        trustDecision: true,
        digest: "d1",
        kind: "connector",
        operatorSuppliedOrigin: true,
      }) as unknown as InstallTrustAnchor,
    storeRoot: root,
    discoverRecords: async () => [
      {
        packageName: PACKAGE,
        storeDir,
        declaredDigest: "d1",
        kind: "connector",
        uiSurface: "schema-config",
      } as unknown as PackageStoreRecord,
    ],
    verifyIntegrity: async () => integrityVerified,
  });
}

function shipLogo(svg: string) {
  writeFileSync(path.join(storeDir, "cinatra", "logo.svg"), svg);
  return "./cinatra/logo.svg";
}

describe("the declared logo of a connector installed at run time", () => {
  it("keeps the declared SVG as an inline picture", async () => {
    const result = await card(shipLogo(CLEAN));
    expect(result?.logo).toBe(
      `data:image/svg+xml;base64,${Buffer.from(CLEAN, "utf8").toString("base64")}`,
    );
  });

  it.each([
    ["a script", "<svg><script>alert(1)</script></svg>"],
    ["an event handler", '<svg onload="alert(1)"><path d="M0 0"/></svg>'],
    ["an external reference", '<svg><path fill="url(https://evil.example/x)" d="M0 0"/></svg>'],
    ["an external image", '<svg><image href="https://evil.example/x.png"/></svg>'],
    ["too many bytes", `<svg><path d="${"M0 0".repeat(5000)}"/></svg>`],
    ["no SVG", "<html></html>"],
  ])("gives no logo for a file with %s, and keeps the card", async (_name, svg) => {
    const result = await card(shipLogo(svg));
    expect(result?.displayName).toBe("Made Up");
    expect(result?.logo).toBeNull();
  });

  it("gives no logo for a path outside the package", async () => {
    writeFileSync(path.join(root, "outside.svg"), CLEAN);
    symlinkSync(path.join(root, "outside.svg"), path.join(storeDir, "cinatra", "link.svg"));
    expect((await card("../outside.svg"))?.logo).toBeNull();
    expect((await card(path.join(root, "outside.svg")))?.logo).toBeNull();
    expect((await card("./cinatra/link.svg"))?.logo).toBeNull();
  });

  it("gives no logo for a missing file, a folder, another format or no declaration", async () => {
    mkdirSync(path.join(storeDir, "folder.svg"));
    for (const logo of ["./missing.svg", "./folder.svg", "./package.json", "data:image/png;base64,AAAA", 7, undefined]) {
      expect((await card(logo))?.logo).toBeNull();
    }
  });

  it("reads nothing from a package that fails the trust gate", async () => {
    expect(await card(shipLogo(CLEAN), false)).toBeNull();
  });
});
