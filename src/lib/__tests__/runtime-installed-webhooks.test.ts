import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

// The inbound webhooks of a connector installed at RUN TIME reach the webhook
// route (cinatra#5459): `cinatra.webhooks` is read from the install with the
// generator's rule, `resolveWebhook` resolves the hook beside the generated map,
// the handler is the installed module, and the teardown removes the hooks. The
// full install road over a made-up signed connector is proven in
// made-up-extension-border-proof.test.ts; this file pins the rules.

vi.mock("server-only", () => ({}));

// The module under test (the runtime package loader, which holds the run-time
// webhooks) is loaded inside each case (not by a static import), so a tree without
// the section fails each case with the missing function's name.
// red-first-expect: recordRuntimeInstalledWebhooks is not a function
const load = () => import("../runtime-package-loader");
import { resolveWebhook, buildWebhookHandler } from "@/lib/webhook-registry.server";

const CONNECTOR = "@ornavel/tessik-connector";
const ARTIFACT = "@ornavel/tessik-artifact";

let root: string;
beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "runtime-installed-webhooks-"));
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});
afterEach(async () => {
  const { clearRuntimeInstalledWebhooksForPackage } = await load();
  for (const pkg of [CONNECTOR, ARTIFACT]) clearRuntimeInstalledWebhooksForPackage(pkg);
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

function connector(name: string, webhooks: unknown) {
  return { name, version: "1.0.0", cinatra: { kind: "connector", webhooks } };
}

describe("a connector installed at run time: its webhook reaches the webhook route", () => {
  it("the webhook lookup resolves the hook, and the handler comes from the install", async () => {
    const { recordRuntimeInstalledWebhooks } = await load();
    const dir = await storeDir(
      "ok",
      connector(CONNECTOR, { hooks: [{ id: "ping", handler: "./hooks/ping.mjs", factory: "createPing", rejectStatus: 422 }] }),
      { "hooks/ping.mjs": HOOK_MODULE },
    );
    const recorded = await recordRuntimeInstalledWebhooks({ packageName: CONNECTOR, kind: "connector", storeDir: dir });
    expect(recorded).toEqual({ webhooks: ["ornavel/tessik-connector/ping"], refused: [] });
    const hook = resolveWebhook("ornavel", "tessik-connector", "ping");
    expect(hook).toMatchObject({ packageName: CONNECTOR, factory: "createPing", label: "Ping", rejectStatus: 422 });
    const handler = await buildWebhookHandler("ornavel/tessik-connector/ping", hook!);
    expect(await handler({} as never)).toEqual({ outcome: "accepted", detail: { from: "install" } });
    // A hook the package does not declare is a clean miss.
    expect(resolveWebhook("ornavel", "tessik-connector", "other")).toBeNull();
  });

  it("a handler that is not a built module inside the package is refused, the others are taken", async () => {
    const { recordRuntimeInstalledWebhooks } = await load();
    const dir = await storeDir(
      "bad-handlers",
      connector(CONNECTOR, {
        hooks: [
          { id: "ok", handler: "./hooks/ping.mjs", factory: "createPing" },
          { id: "escape", handler: "./../outside.mjs", factory: "createPing" },
          { id: "source", handler: "./src/ping.ts", factory: "createPing" },
        ],
      }),
      { "hooks/ping.mjs": HOOK_MODULE, "src/ping.ts": HOOK_MODULE },
    );
    const recorded = await recordRuntimeInstalledWebhooks({ packageName: CONNECTOR, kind: "connector", storeDir: dir });
    expect(recorded.webhooks).toEqual(["ornavel/tessik-connector/ok"]);
    expect(recorded.refused).toHaveLength(2);
    expect(resolveWebhook("ornavel", "tessik-connector", "escape")).toBeNull();
    expect(resolveWebhook("ornavel", "tessik-connector", "source")).toBeNull();
  });

  it("a declaration that breaks the generator's rule is refused whole", async () => {
    const { recordRuntimeInstalledWebhooks } = await load();
    const dir = await storeDir("bad-decl", connector(CONNECTOR, { hooks: [{ id: "Not Kebab", handler: "./hooks/ping.mjs", factory: "createPing" }] }), {
      "hooks/ping.mjs": HOOK_MODULE,
    });
    const recorded = await recordRuntimeInstalledWebhooks({ packageName: CONNECTOR, kind: "connector", storeDir: dir });
    expect(recorded.webhooks).toEqual([]);
    expect(recorded.refused).toEqual([`${CONNECTOR} cinatra.webhooks.hooks[0].id: must be a kebab-case hook id`]);
  });

  it("a package that is not a connector declares no webhook", async () => {
    const { recordRuntimeInstalledWebhooks } = await load();
    const dir = await storeDir(
      "artifact",
      { name: ARTIFACT, version: "1.0.0", cinatra: { kind: "artifact", webhooks: { hooks: [{ id: "ping", handler: "./hooks/ping.mjs", factory: "createPing" }] } } },
      { "hooks/ping.mjs": HOOK_MODULE },
    );
    const recorded = await recordRuntimeInstalledWebhooks({ packageName: ARTIFACT, kind: "artifact", storeDir: dir });
    expect(recorded.webhooks).toEqual([]);
    expect(resolveWebhook("ornavel", "tessik-artifact", "ping")).toBeNull();
  });

  it("a later activation replaces the hooks; the teardown removes them and nothing of another package", async () => {
    const { recordRuntimeInstalledWebhooks, clearRuntimeInstalledWebhooksForPackage } = await load();
    const v1 = await storeDir("v1", connector(CONNECTOR, { hooks: [{ id: "old", handler: "./hooks/ping.mjs", factory: "createPing" }] }), {
      "hooks/ping.mjs": HOOK_MODULE,
    });
    const v2 = await storeDir("v2", connector(CONNECTOR, { hooks: [{ id: "new", handler: "./hooks/ping.mjs", factory: "createPing" }] }), {
      "hooks/ping.mjs": HOOK_MODULE,
    });
    await recordRuntimeInstalledWebhooks({ packageName: CONNECTOR, kind: "connector", storeDir: v1 });
    await recordRuntimeInstalledWebhooks({ packageName: CONNECTOR, kind: "connector", storeDir: v2 });
    expect(resolveWebhook("ornavel", "tessik-connector", "old")).toBeNull();
    expect(resolveWebhook("ornavel", "tessik-connector", "new")?.packageName).toBe(CONNECTOR);
    expect(clearRuntimeInstalledWebhooksForPackage(ARTIFACT)).toEqual([]);
    expect(clearRuntimeInstalledWebhooksForPackage(CONNECTOR)).toEqual(["ornavel/tessik-connector/new"]);
    expect(resolveWebhook("ornavel", "tessik-connector", "new")).toBeNull();
  });
});
