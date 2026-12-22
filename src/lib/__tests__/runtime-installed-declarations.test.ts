import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// What a package installed at RUN TIME declares for core reaches its consumer
// (cinatra#5459): `cinatra.roles` the role lookup, a connector's
// `cinatra.webhooks` the webhook route's lookup and `cinatra.streams` the stream
// route's lookup, read from the install with the generator's rules. One claimant
// per role and per stream slug holds against the generated map and the other
// run-time installs, and the teardown removes a package's entries. The full
// install road over a made-up signed package is proven in
// made-up-extension-border-proof.test.ts; this file pins the rules.

vi.mock("server-only", () => ({}));
// Whether a reservation's package still has a live install row (a stale one is dropped).
const { liveRowMock } = vi.hoisted(() => ({ liveRowMock: vi.fn<(pkg: string) => Promise<boolean>>(async () => true) }));
vi.mock("@/lib/artifacts/artifact-extension-access", () => ({ hasLiveInstallRow: liveRowMock }));

import {
  recordRuntimeInstalledDeclarations,
  enforceRuntimeInstalledClaimsInertly,
  RuntimeInstalledClaimError,
  clearRuntimeInstalledDeclarationsForPackage,
  releaseRuntimeInstalledClaimsOnFailure,
  releaseRuntimeInstalledClaimReservationsForPackage,
} from "@/lib/runtime-installed-declarations";
import { resolveExtensionRole } from "@/lib/extension-roles";
import { resolveWebhook, buildWebhookHandler } from "@/lib/webhook-registry.server";
import { resolveStream, buildStreamHandler } from "@/lib/stream-registry.server";
import { GENERATED_AGENT_ROLE_BINDINGS } from "@/lib/generated/agent-bindings";

const SCOPE = "@ornavel";
const CONNECTOR = `${SCOPE}/tessik-connector`;
const OTHER = `${SCOPE}/brumel-connector`;
const ARTIFACT = `${SCOPE}/tessik-artifact`;
const role = (r: string) => r as Parameters<typeof resolveExtensionRole>[0];

let root: string;

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "runtime-installed-declarations-"));
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});
afterEach(() => {
  for (const pkg of [CONNECTOR, OTHER, ARTIFACT]) {
    clearRuntimeInstalledDeclarationsForPackage(pkg);
    releaseRuntimeInstalledClaimReservationsForPackage(pkg);
  }
  liveRowMock.mockReset().mockResolvedValue(true);
});

/** A materialized package: its package.json and files, in a dir of its own. */
async function storeDir(dirName: string, manifest: Record<string, unknown>, files: Record<string, string> = {}) {
  const dir = path.join(root, dirName);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "package.json"), JSON.stringify(manifest));
  for (const [name, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await writeFile(path.join(dir, name), content);
  }
  return dir;
}

const HOOK_MODULE = `export function createPing() {\n  return async () => ({ outcome: "accepted", detail: { from: "install" } });\n}\n`;
const STREAM_MODULE = `export function createFeed() {\n  return async function* () {\n    yield { id: "1", data: "from-install" };\n  };\n}\n`;

function connectorManifest(name: string, cinatra: Record<string, unknown>) {
  return { name, version: "1.0.0", cinatra: { kind: "connector", ...cinatra } };
}

describe("a connector installed at run time: its webhook and stream reach their routes", () => {
  it("the webhook lookup and the stream lookup resolve them, and the handlers come from the install", async () => {
    const dir = await storeDir("connector-ok", connectorManifest(CONNECTOR, {
      webhooks: { hooks: [{ id: "ping", handler: "./hooks/ping.mjs", factory: "createPing", rejectStatus: 422 }] },
      streams: { streams: [{ streamSlug: "tessik-feed", label: "Tessik feed", handler: "./streams/feed.mjs", factory: "createFeed" }] },
    }), { "hooks/ping.mjs": HOOK_MODULE, "streams/feed.mjs": STREAM_MODULE });

    const recorded = await recordRuntimeInstalledDeclarations({ packageName: CONNECTOR, kind: "connector", storeDir: dir, source: "loader" });
    expect(recorded).toEqual({ roles: [], webhooks: ["ornavel/tessik-connector/ping"], streams: ["tessik-feed"], refused: [] });

    const hook = resolveWebhook("ornavel", "tessik-connector", "ping");
    expect(hook).toMatchObject({ packageName: CONNECTOR, factory: "createPing", label: "Ping", rejectStatus: 422 });
    const handler = await buildWebhookHandler("ornavel/tessik-connector/ping", hook!);
    expect(await handler({} as never)).toEqual({ outcome: "accepted", detail: { from: "install" } });

    const stream = resolveStream("tessik-feed");
    expect(stream).toMatchObject({ packageName: CONNECTOR, factory: "createFeed", label: "Tessik feed" });
    const frames: string[] = [];
    for await (const f of await (await buildStreamHandler("tessik-feed", stream!))({ request: new Request("https://x.invalid/"), streamId: "1" })) {
      frames.push(f.data as string);
    }
    expect(frames).toEqual(["from-install"]);
    // A prototype name is still a clean miss.
    expect(resolveStream("__proto__")).toBeNull();
  });

  it("a handler that is not a built module inside the package is refused, the others are taken", async () => {
    const dir = await storeDir("connector-bad-handlers", connectorManifest(CONNECTOR, {
      webhooks: {
        hooks: [
          { id: "ok", handler: "./hooks/ping.mjs", factory: "createPing" },
          { id: "escape", handler: "./../outside.mjs", factory: "createPing" },
          { id: "source", handler: "./src/ping.ts", factory: "createPing" },
        ],
      },
    }), { "hooks/ping.mjs": HOOK_MODULE, "src/ping.ts": HOOK_MODULE });
    const recorded = await recordRuntimeInstalledDeclarations({ packageName: CONNECTOR, kind: "connector", storeDir: dir, source: "loader" });
    expect(recorded.webhooks).toEqual(["ornavel/tessik-connector/ok"]);
    expect(recorded.refused).toHaveLength(2);
    expect(resolveWebhook("ornavel", "tessik-connector", "escape")).toBeNull();
    expect(resolveWebhook("ornavel", "tessik-connector", "source")).toBeNull();
  });

  it("a package that is not a connector declares no webhook or stream", async () => {
    const dir = await storeDir("artifact-with-hooks", {
      name: ARTIFACT,
      version: "1.0.0",
      cinatra: {
        kind: "artifact",
        webhooks: { hooks: [{ id: "ping", handler: "./hooks/ping.mjs", factory: "createPing" }] },
      },
    }, { "hooks/ping.mjs": HOOK_MODULE });
    const recorded = await recordRuntimeInstalledDeclarations({ packageName: ARTIFACT, kind: "artifact", storeDir: dir, source: "loader" });
    expect(recorded.webhooks).toEqual([]);
    expect(resolveWebhook("ornavel", "tessik-artifact", "ping")).toBeNull();
  });

  it("a stream slug another run-time install owns is refused", async () => {
    const decl = { streams: [{ streamSlug: "shared-feed", label: "Feed", handler: "./streams/feed.mjs", factory: "createFeed" }] };
    const first = await storeDir("first-stream", connectorManifest(CONNECTOR, { streams: decl }), { "streams/feed.mjs": STREAM_MODULE });
    const second = await storeDir("second-stream", connectorManifest(OTHER, { streams: decl }), { "streams/feed.mjs": STREAM_MODULE });
    await recordRuntimeInstalledDeclarations({ packageName: CONNECTOR, kind: "connector", storeDir: first, source: "loader" });
    const recorded = await recordRuntimeInstalledDeclarations({ packageName: OTHER, kind: "connector", storeDir: second, source: "loader" });
    expect(recorded.refused).toEqual([`duplicate stream slug "shared-feed" (${CONNECTOR} and ${OTHER})`]);
    expect(resolveStream("shared-feed")?.packageName).toBe(CONNECTOR);
  });
});

describe("a role claimed by a run-time install: one claimant", () => {
  it("resolves to the installing package; a second claimant and a claim of a build-time role are refused", async () => {
    const [buildRole, buildClaimant] = Object.entries(GENERATED_AGENT_ROLE_BINDINGS)[0]!;
    const first = await storeDir("role-first", { name: ARTIFACT, version: "1.0.0", cinatra: { kind: "artifact", roles: ["tessik-keeper"] } });
    const second = await storeDir("role-second", connectorManifest(OTHER, { roles: ["tessik-keeper", buildRole, "brumel-own"] }));

    expect((await recordRuntimeInstalledDeclarations({ packageName: ARTIFACT, kind: "artifact", storeDir: first, source: "loader" })).roles).toEqual(["tessik-keeper"]);
    expect(resolveExtensionRole(role("tessik-keeper"))).toBe(ARTIFACT);

    const recorded = await recordRuntimeInstalledDeclarations({ packageName: OTHER, kind: "connector", storeDir: second, source: "loader" });
    expect(recorded.roles, "the claim no one else holds is taken").toEqual(["brumel-own"]);
    expect(recorded.refused).toEqual([
      `role "tessik-keeper" claimed by BOTH ${ARTIFACT} and ${OTHER} (roles must have exactly one claimant)`,
      `role "${buildRole}" claimed by BOTH ${buildClaimant} and ${OTHER} (roles must have exactly one claimant)`,
    ]);
    expect(resolveExtensionRole(role("tessik-keeper"))).toBe(ARTIFACT);
    expect(resolveExtensionRole(role(buildRole))).toBe(buildClaimant);
    expect(resolveExtensionRole(role("brumel-own"))).toBe(OTHER);
  });

  it("the install road refuses a package whose role is held, and removes its materialized dir", async () => {
    const first = await storeDir("gate-first", { name: ARTIFACT, version: "1.0.0", cinatra: { kind: "artifact", roles: ["gate-keeper"] } });
    await recordRuntimeInstalledDeclarations({ packageName: ARTIFACT, kind: "artifact", storeDir: first, source: "loader" });
    const second = await storeDir("gate-second", connectorManifest(OTHER, { roles: ["gate-keeper"] }));
    const gcStoreDir = vi.fn(async (dir: string) => rm(dir, { recursive: true, force: true }));
    const refused = enforceRuntimeInstalledClaimsInertly({ gcStoreDir }, { storeDir: second, packageName: OTHER, isLiveDigest: () => false });
    await expect(refused).rejects.toBeInstanceOf(RuntimeInstalledClaimError);
    await expect(refused).rejects.toThrow(`role "gate-keeper" claimed by BOTH ${ARTIFACT} and ${OTHER}`);
    expect(gcStoreDir).toHaveBeenCalledWith(second);
    expect(existsSync(second)).toBe(false);
    // The package itself may install again (an update): its own claim is no collision.
    await expect(
      enforceRuntimeInstalledClaimsInertly({}, { storeDir: first, packageName: ARTIFACT, isLiveDigest: () => true }),
    ).resolves.toBeUndefined();
  });
});

describe("two installs in flight that claim the same role or stream slug", () => {
  const THIRD = `${SCOPE}/cindral-connector`;
  afterEach(() => {
    clearRuntimeInstalledDeclarationsForPackage(THIRD);
    releaseRuntimeInstalledClaimReservationsForPackage(THIRD);
  });

  it("exactly one passes the check; the other is refused while the first is in flight or finalized", async () => {
    const claims = { roles: ["race-keeper"], streams: { streams: [{ streamSlug: "race-feed", label: "Race", handler: "./streams/feed.mjs", factory: "createFeed" }] } };
    const a = await storeDir("race-a", connectorManifest(CONNECTOR, claims), { "streams/feed.mjs": STREAM_MODULE });
    const b = await storeDir("race-b", connectorManifest(OTHER, claims), { "streams/feed.mjs": STREAM_MODULE });
    const results = await Promise.allSettled([
      enforceRuntimeInstalledClaimsInertly({}, { storeDir: a, packageName: CONNECTOR, isLiveDigest: () => true }),
      enforceRuntimeInstalledClaimsInertly({}, { storeDir: b, packageName: OTHER, isLiveDigest: () => true }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const refusal = String((results.find((r) => r.status === "rejected") as PromiseRejectedResult).reason);
    expect(refusal).toContain(`role "race-keeper" claimed by BOTH`);
    expect(refusal).toContain(`duplicate stream slug "race-feed"`);
  });

  it("an install that does not finalize gives its reservation back; one that finalizes keeps it", async () => {
    const claims = { roles: ["relay-keeper"] };
    const a = await storeDir("relay-a", connectorManifest(CONNECTOR, claims));
    const b = await storeDir("relay-b", connectorManifest(OTHER, claims));
    const c = await storeDir("relay-c", connectorManifest(THIRD, claims));
    // A passes the check, then its install fails before it finalizes.
    await expect(
      releaseRuntimeInstalledClaimsOnFailure(
        CONNECTOR,
        enforceRuntimeInstalledClaimsInertly({}, { storeDir: a, packageName: CONNECTOR, isLiveDigest: () => true }).then(() => {
          throw new Error("a later gate refused it");
        }),
      ),
    ).rejects.toThrow("a later gate refused it");
    // B may claim the role now, and finalizes.
    await releaseRuntimeInstalledClaimsOnFailure(
      OTHER,
      enforceRuntimeInstalledClaimsInertly({}, { storeDir: b, packageName: OTHER, isLiveDigest: () => true }).then(() => ({ installed: true })),
    );
    // C is refused: B's finalized install keeps the claim.
    await expect(
      enforceRuntimeInstalledClaimsInertly({}, { storeDir: c, packageName: THIRD, isLiveDigest: () => true }),
    ).rejects.toThrow(`role "relay-keeper" claimed by BOTH ${OTHER} and ${THIRD}`);
  });
});

describe("a finalized install keeps its claim across its own activation teardown", () => {
  // The capability teardown (extension-capability-teardown.ts) calls this slot; every
  // activation, hot update and metadata-only update fires it before the loader records.
  const teardown = (pkg: string) =>
    (globalThis as unknown as Record<symbol, (p: string) => unknown>)[
      Symbol.for("@cinatra-ai/host:runtime-installed-declarations-teardown/v1")
    ]!(pkg);
  const install = (storeDir: string, packageName: string) =>
    releaseRuntimeInstalledClaimsOnFailure(
      packageName,
      enforceRuntimeInstalledClaimsInertly({}, { storeDir, packageName, isLiveDigest: () => true }).then(() => ({ installed: true })),
    );

  it("a claimant during the activation of a fresh install loses; the original keeps the claim", async () => {
    const claims = { roles: ["act-keeper"], streams: { streams: [{ streamSlug: "act-feed", label: "Act", handler: "./streams/feed.mjs", factory: "createFeed" }] } };
    const a = await storeDir("act-a", connectorManifest(CONNECTOR, claims), { "streams/feed.mjs": STREAM_MODULE });
    const c = await storeDir("act-c", connectorManifest(OTHER, claims), { "streams/feed.mjs": STREAM_MODULE });
    await install(a, CONNECTOR); // finalized
    teardown(CONNECTOR); // the activation's teardown, before the loader records
    await expect(enforceRuntimeInstalledClaimsInertly({}, { storeDir: c, packageName: OTHER, isLiveDigest: () => true })).rejects.toThrow(
      `role "act-keeper" claimed by BOTH ${CONNECTOR} and ${OTHER}`,
    );
    // The loader then records A's declarations: the role and the stream are A's.
    const recorded = await recordRuntimeInstalledDeclarations({ packageName: CONNECTOR, kind: "connector", storeDir: a, source: "loader" });
    expect(recorded.refused).toEqual([]);
    expect(resolveExtensionRole(role("act-keeper"))).toBe(CONNECTOR);
    expect(resolveStream("act-feed")?.packageName).toBe(CONNECTOR);
  });

  it("a claimant during a hot update, or the update of a kind nothing activates, loses; the original keeps the claim", async () => {
    const claims = { roles: ["upd-keeper"] };
    const a1 = await storeDir("upd-a1", connectorManifest(CONNECTOR, claims));
    const a2 = await storeDir("upd-a2", connectorManifest(CONNECTOR, claims));
    const c = await storeDir("upd-c", connectorManifest(OTHER, claims));
    await install(a1, CONNECTOR);
    await recordRuntimeInstalledDeclarations({ packageName: CONNECTOR, kind: "connector", storeDir: a1, source: "loader" });
    await install(a2, CONNECTOR); // the update passes its own check
    teardown(CONNECTOR); // the update's teardown; for an agent or skill nothing records again
    await expect(enforceRuntimeInstalledClaimsInertly({}, { storeDir: c, packageName: OTHER, isLiveDigest: () => true })).rejects.toThrow(
      `role "upd-keeper" claimed by BOTH ${CONNECTOR} and ${OTHER}`,
    );
    await expect(install(a2, CONNECTOR)).resolves.toEqual({ installed: true });
  });

  it("once the original's install row is gone (uninstalled), its claim is free", async () => {
    const claims = { roles: ["gone-keeper"] };
    const a = await storeDir("gone-a", connectorManifest(CONNECTOR, claims));
    const c = await storeDir("gone-c", connectorManifest(OTHER, claims));
    await install(a, CONNECTOR);
    teardown(CONNECTOR);
    liveRowMock.mockImplementation(async (pkg: string) => pkg !== CONNECTOR);
    await expect(install(c, OTHER)).resolves.toEqual({ installed: true });
  });
});

describe("the teardown removes what a run-time install declared", () => {
  it("clears its roles, webhooks and streams and nothing of another package", async () => {
    const dir = await storeDir("teardown", connectorManifest(CONNECTOR, {
      roles: ["tessik-teardown"],
      webhooks: { hooks: [{ id: "ping", handler: "./hooks/ping.mjs", factory: "createPing" }] },
      streams: { streams: [{ streamSlug: "tessik-down", label: "Down", handler: "./streams/feed.mjs", factory: "createFeed" }] },
    }), { "hooks/ping.mjs": HOOK_MODULE, "streams/feed.mjs": STREAM_MODULE });
    const other = await storeDir("teardown-other", { name: ARTIFACT, version: "1.0.0", cinatra: { kind: "artifact", roles: ["tessik-stays"] } });
    await recordRuntimeInstalledDeclarations({ packageName: CONNECTOR, kind: "connector", storeDir: dir, source: "loader" });
    await recordRuntimeInstalledDeclarations({ packageName: ARTIFACT, kind: "artifact", storeDir: other, source: "loader" });

    expect(clearRuntimeInstalledDeclarationsForPackage(CONNECTOR)).toEqual({
      roles: ["tessik-teardown"],
      webhooks: ["ornavel/tessik-connector/ping"],
      streams: ["tessik-down"],
    });
    expect(resolveExtensionRole(role("tessik-teardown"))).toBeUndefined();
    expect(resolveWebhook("ornavel", "tessik-connector", "ping")).toBeNull();
    expect(resolveStream("tessik-down")).toBeNull();
    expect(resolveExtensionRole(role("tessik-stays"))).toBe(ARTIFACT);
  });
});
