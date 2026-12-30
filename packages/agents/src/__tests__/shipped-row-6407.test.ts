// cinatra#6407 — the shipped-row judgement (lifted unchanged out of
// readInstalledClaimManifest) asked for an AGENT: a static-bundle anchor row
// counts only when the generated image inventory, and the digest the image
// recorded, bind it. Made-up package names only.
import { beforeEach, describe, expect, it, vi } from "vitest";

const SHIPPED_AGENT = "@example-vendor/shipped-helper-agent";
const DIGEST = "a".repeat(64);

const imageMock = vi.hoisted(() => ({
  STATIC_EXTENSION_MANIFEST: {} as Record<string, unknown>,
}));
vi.mock("@/lib/generated/extensions.server", () => imageMock);
const digestsMock = vi.hoisted(() => ({
  readRecordedBundledDigests: vi.fn(() => new Map<string, { version: string; kind: string; digest: string }>()),
}));
vi.mock("@/lib/bundled-digests", () => digestsMock);

// Before the fix the module has no such export, so each test fails calling it.
// red-first-expect: shippedRowImage is not a function
import { isShippedRowSource, shippedRowImage } from "../install-from-package";

function bundledRow(extra: { kind?: string; version?: string; sourceVersion?: string; digest?: string; organizationId?: string | null } = {}) {
  return {
    id: "row-1",
    packageName: SHIPPED_AGENT,
    ownerLevel: "platform",
    ownerId: null,
    organizationId: extra.organizationId ?? null,
    kind: extra.kind ?? "agent",
    status: "locked",
    source: {
      type: "bundled",
      packageName: SHIPPED_AGENT,
      version: extra.sourceVersion ?? "2.0.0",
      ...(extra.digest ? { digest: extra.digest } : {}),
    },
    version: extra.version ?? "2.0.0",
    isDefault: true,
    requiredInProd: true,
    dependencies: [],
    manifestHash: null,
  } as never;
}

beforeEach(() => {
  imageMock.STATIC_EXTENSION_MANIFEST = {
    [SHIPPED_AGENT]: {
      packageName: SHIPPED_AGENT,
      kind: "agent",
      version: "2.0.0",
      sourceDir: "extensions/example-vendor/shipped-helper-agent",
    },
  };
  digestsMock.readRecordedBundledDigests.mockReturnValue(new Map());
});

describe("shippedRowImage for an agent (cinatra#6407)", () => {
  it("a bundled anchor row the image inventory binds is the shipped agent", async () => {
    expect(await shippedRowImage(bundledRow(), "agent")).toEqual({
      sourceDir: "extensions/example-vendor/shipped-helper-agent",
      version: "2.0.0",
    });
  });

  it("with the digest the image recorded, it binds; with another digest, it does not", async () => {
    digestsMock.readRecordedBundledDigests.mockReturnValue(
      new Map([[SHIPPED_AGENT, { version: "2.0.0", kind: "agent", digest: DIGEST }]]),
    );
    expect(await shippedRowImage(bundledRow({ digest: DIGEST }), "agent")).not.toBeNull();
    expect(await shippedRowImage(bundledRow({ digest: "b".repeat(64) }), "agent")).toBeNull();
  });

  it("a row whose version is not the image's is not the shipped agent", async () => {
    expect(await shippedRowImage(bundledRow({ version: "1.9.0", sourceVersion: "1.9.0" }), "agent")).toBeNull();
  });

  it("a package the image does not carry is not shipped", async () => {
    imageMock.STATIC_EXTENSION_MANIFEST = {};
    expect(await shippedRowImage(bundledRow(), "agent")).toBeNull();
  });

  it("an organization row or another kind is not the shipped agent", async () => {
    expect(await shippedRowImage(bundledRow({ organizationId: "org-1" }), "agent")).toBeNull();
    expect(await shippedRowImage(bundledRow(), "artifact")).toBeNull();
  });

  it("a version beside the default one is not a shipped row, also with the bundled source (cinatra#7308)", () => {
    expect(isShippedRowSource({ ...(bundledRow() as object), isDefault: false } as never)).toBe(false);
  });

  it("a registry install row is not a shipped row", async () => {
    const row = {
      ...(bundledRow() as object),
      source: { type: "verdaccio", packageName: SHIPPED_AGENT, version: "2.0.0", registryUrl: "https://r.example", integrity: "sha512-x" },
    } as never;
    expect(isShippedRowSource(row)).toBe(false);
    expect(await shippedRowImage(row, "agent")).toBeNull();
  });
});
