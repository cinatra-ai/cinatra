// red-first-pin: a hook gets neither port without an install owner
// red-first-pin: register ports still require an actor during a hook
// cinatra#4098 — `runDevAutoSetup` by install: development runs the connector
// devSetup hooks (as today), a preview instance (the `preview` install profile
// on a production runtime) runs the connector hooks ONLY, and a production
// deployment skips everything. The development fixture account stays unseeded
// on a preview: its rule keeps refusing a production runtime.
//
// The working directory has NO `extensions/` folder, as in the image: the
// shell names the connectors from the generated loader map, which serves one
// or two fake hooks. Every database, sign-in, fixture-password and
// connection-owner seam is a module mock registered ONCE (KB-133: no per-case
// re-registration), so no case reaches a database, a file under the instance
// or a container. On a preview the install-made connections belong to the
// first administrator (cinatra#4112), and a connection an earlier development
// boot made for the fixture account is handed over to them when the hook that
// made it asks the host's generic hand-over helper on its context (cinatra#4137).
//
// All settings and secrets are made up.

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ExtensionDevSetupContext, ExtensionDevSetupModule } from "@cinatra-ai/sdk-extensions";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Every value a hoisted `vi.mock` factory reads is made by `vi.hoisted`.
const h = vi.hoisted(() => ({
  FAKE_PACKAGE: "@cinatra-unit/fake-4098-connector",
  OTHER_PACKAGE: "@cinatra-unit/second-4098-connector",
  config: new Map<string, unknown>(),
  requested: ["settings", "secrets"],
  spawnSync: vi.fn(),
  runDevSetup: vi.fn<ExtensionDevSetupModule["runDevSetup"]>(async () => ({ status: "skipped" as const, reason: "unit fake hook" })),
  runPostgresQueriesSync: vi.fn<(...args: unknown[]) => Array<{ rows: unknown[] }>>(() => [{ rows: [] }]),
  signUpEmail: vi.fn<(...args: unknown[]) => Promise<never>>(async () => {
    throw new Error("no sign-in store in a unit test");
  }),
  resolveDevFixturePassword: vi.fn(() => ({ password: "unit-only", source: "generated" })),
  setDevActorForExternalMcp: vi.fn(),
  devReownRefusedFixtureConnection: vi.fn<
    (input: { serverId: string; refusedFixtureUserId: string; checkKey: unknown }) => Promise<"reowned">
  >(async () => "reowned"),
  checkKey: vi.fn(async () => "ok" as const),
  rotateDevFixturePassword: vi.fn(),
  retireDevFixturePassword: vi.fn(),
  // The rows the database answers by the query it is asked: the first
  // administrator (the query that names the `admin` role), the fixture account
  // (the query by e-mail address) and an organisation membership.
  rows: { firstAdministrator: [] as Array<{ id: string }>, fixture: [] as Array<{ id: string }>, member: [] as Array<{ id: string }> },
}));
const {
  FAKE_PACKAGE,
  OTHER_PACKAGE,
  runDevSetup,
  runPostgresQueriesSync,
  signUpEmail,
  resolveDevFixturePassword,
  setDevActorForExternalMcp,
  devReownRefusedFixtureConnection,
  rotateDevFixturePassword,
  retireDevFixturePassword,
} = h;

vi.mock("node:child_process", () => ({ spawnSync: (...args: unknown[]) => h.spawnSync(...args) }));

vi.mock("@/lib/generated/extensions.server", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  STATIC_EXTENSION_MANIFEST: {
    [h.FAKE_PACKAGE]: {
      requestedHostPorts: h.requested,
      resolution: "required",
      envOverrides: { SAMPLE_URL: "settings:url", SAMPLE_TOKEN: "secrets:token" },
    },
    [h.OTHER_PACKAGE]: { requestedHostPorts: ["settings", "secrets"] },
  },
  GENERATED_DEV_SETUP_MODULES: {
    [h.FAKE_PACKAGE]: { resolution: "guardedOptional", load: async () => ({ runDevSetup: h.runDevSetup }) },
  },
}));

vi.mock("@/lib/postgres-sync", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  runPostgresQueriesSync: (...args: unknown[]) => h.runPostgresQueriesSync(...args),
}));

vi.mock("@/lib/auth", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  auth: { api: { signUpEmail: (...args: unknown[]) => h.signUpEmail(...args) }, $context: Promise.resolve({}) },
}));

vi.mock("@/lib/dev-fixture-secret", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveDevFixturePassword: () => h.resolveDevFixturePassword(),
  printDevFixtureSecretOnce: vi.fn(),
  writeDevFixtureIdentityFile: vi.fn(),
  removeDevFixturePasswordFile: vi.fn(),
  rotateDevFixturePassword: (...args: unknown[]) => h.rotateDevFixturePassword(...args),
  retireDevFixturePassword: (...args: unknown[]) => h.retireDevFixturePassword(...args),
}));

vi.mock("@/lib/external-mcp-registry", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getDevInstallConnectionOwner: () => h.setDevActorForExternalMcp.mock.calls.at(-1)?.[0] ?? null,
  setDevActorForExternalMcp: (...args: unknown[]) => h.setDevActorForExternalMcp(...args),
  devReownRefusedFixtureConnection: (input: { serverId: string; refusedFixtureUserId: string; checkKey: unknown }) =>
    h.devReownRefusedFixtureConnection(input),
}));

vi.mock("@cinatra-ai/mcp-server/credentials", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getMcpPublicBaseUrl: () => ({ publicBaseUrl: null, publicBaseUrlSource: "none" }),
}));

vi.mock("@/lib/database", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readConnectorConfigFromDatabase: vi.fn((key: string) => h.config.get(key) ?? null),
  writeConnectorConfigToDatabase: (key: string, value: unknown) => h.config.set(key, value),
  deleteConnectorConfig: (key: string) => h.config.delete(key),
  compareAndSetExtensionSetting: async (key: string, _mark: string, expected: unknown, next: unknown) => {
    if (JSON.stringify(h.config.get(key) ?? null) !== JSON.stringify(expected)) return false;
    if (next === null) h.config.delete(key);
    else h.config.set(key, next);
    return true;
  },
}));

vi.mock("@/lib/auth-session", () => ({
  getAuthSession: async () => null,
  getActorContext: async () => undefined,
}));

import { createExtensionHostContext } from "@/lib/extension-host-context";
import { readConnectorConfigFromDatabase } from "@/lib/database";
import { GENERATED_DEV_SETUP_MODULES } from "@/lib/generated/extensions.server";
import { decryptSecret, encryptSecret } from "@/lib/instance-secrets";
import { runDevAutoSetup } from "@/lib/dev-auto-setup";
import { devFixtureSeedingAllowed } from "@/lib/dev-fixture-secret";

const KEYS = ["CINATRA_RUNTIME_MODE", "CINATRA_INSTALL_PROFILE", "NODE_ENV"] as const;
type Env = Partial<Record<(typeof KEYS)[number], string>>;

// NODE_ENV is typed read-only on process.env; the cases set it through this view.
const ENV = process.env as Record<string, string | undefined>;

let root = "";
let saved: Record<string, string | undefined> = {};
let cwdSpy: { mockRestore: () => void } | null = null;

beforeAll(() => {
  // An empty working directory: no `extensions/` checkout, as in the image.
  root = mkdtempSync(path.join(tmpdir(), "dev-auto-setup-4098-"));
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  vi.clearAllMocks();
  h.rows.firstAdministrator = [];
  h.rows.fixture = [];
  h.rows.member = [];
  runPostgresQueriesSync.mockImplementation((...args: unknown[]) => {
    const input = args[0] as { queries?: Array<{ text?: string; values?: unknown[] }> } | undefined;
    return (input?.queries ?? []).map((q) => {
      const text = q.text ?? "";
      if (text.includes("'admin'")) return { rows: h.rows.firstAdministrator };
      if (text.includes("WHERE email = $1")) return { rows: h.rows.fixture };
      if (q.values?.[0] === "fixture-1") {
        if (text.includes('SELECT 1 FROM public."user"')) return { rows: [{ ok: 1 }] };
        if (text.includes('public."member"')) return { rows: [{ id: "fixture-org" }] };
      }
      if (text.includes('public."member"')) return { rows: h.rows.member };
      return { rows: [] };
    });
  });
  saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(root);
});

afterEach(() => {
  vi.unstubAllEnvs();
  delete GENERATED_DEV_SETUP_MODULES[OTHER_PACKAGE];
  cwdSpy?.mockRestore();
  cwdSpy = null;
  for (const k of KEYS) {
    if (saved[k] === undefined) delete ENV[k];
    else ENV[k] = saved[k];
  }
});

function setEnv(env: Env): void {
  for (const k of KEYS) {
    if (env[k] === undefined) delete ENV[k];
    else ENV[k] = env[k];
  }
}

describe("dev setup ports", () => {
  const done = { status: "skipped" as const, reason: "finished" };

  beforeEach(() => {
    setEnv({ CINATRA_RUNTIME_MODE: "production", NODE_ENV: "production", CINATRA_INSTALL_PROFILE: "preview" });
    h.rows.firstAdministrator = [{ id: "admin-1" }];
    h.rows.member = [{ id: "org-1" }];
    h.config.clear();
    h.requested.splice(0, h.requested.length, "settings", "secrets");
    vi.stubEnv("CINATRA_ENCRYPTION_KEY", "ab".repeat(32));
    vi.stubEnv("SAMPLE_URL", "override");
    vi.stubEnv("SAMPLE_TOKEN", "override");
  });

  function both(ctx: ExtensionDevSetupContext) {
    expect(ctx).toHaveProperty("settings");
    expect(ctx).toHaveProperty("secrets");
    return { settings: ctx.settings!, secrets: ctx.secrets! };
  }

  // The host catches hook errors. Surface any failed assertions here.
  async function boot() {
    await runDevAutoSetup();
    expect(runDevSetup).toHaveBeenCalled();
    for (const result of runDevSetup.mock.results) await result.value;
  }

  async function roundTrip(ctx: ExtensionDevSetupContext, orgId = "org-1") {
    const { settings, secrets } = both(ctx);
    await settings.set("url", "sample");
    await secrets.set("token", "sample-key");
    expect(h.config.get(`ext:${FAKE_PACKAGE}:${orgId}:url`)).toBe("sample");
    const key = `ext-secret:${FAKE_PACKAGE}:${orgId}:token`;
    const stored = h.config.get(key) as { ciphertext: string; iv: string };
    expect(h.config.size).toBe(2);
    expect(stored.ciphertext).not.toBe("sample-key");
    expect(decryptSecret(stored, key)).toBe("sample-key");
    expect(await settings.get("url")).toBe("sample");
    expect(await secrets.get("token")).toBe("sample-key");
    await settings.delete("url");
    await secrets.delete("token");
    expect(h.config.size).toBe(0);
    return done;
  }

  it("development stores settings and encrypted secrets for the development account", async () => {
    setEnv({ CINATRA_RUNTIME_MODE: "development", NODE_ENV: "test" });
    vi.stubEnv("BETTER_AUTH_URL", "http://localhost:3000");
    vi.stubEnv("NEXT_PUBLIC_APP_URL", undefined);
    vi.stubEnv("NEXT_PUBLIC_BETTER_AUTH_URL", undefined);
    h.rows.fixture = [{ id: "fixture-1" }];
    rotateDevFixturePassword.mockResolvedValueOnce(true);
    runDevSetup.mockImplementationOnce((ctx) => roundTrip(ctx, "fixture-org"));
    await boot();
  });

  it("preview stores settings and encrypted secrets for the install owner", async () => {
    runDevSetup.mockImplementationOnce(roundTrip);
    await boot();
  });

  it("a hook gets only the ports its manifest requests", async () => {
    for (const port of ["settings", "secrets"]) {
      h.requested.splice(0, h.requested.length, port);
      await runDevAutoSetup();
      const ctx = runDevSetup.mock.calls.at(-1)![0];
      expect(ctx).toHaveProperty(port);
      expect(ctx).not.toHaveProperty(port === "settings" ? "secrets" : "settings");
    }
  });

  it("a hook gets neither port without an install owner", async () => {
    h.rows.firstAdministrator = [];
    await boot();
    const ctx = runDevSetup.mock.calls[0][0];
    expect(ctx).not.toHaveProperty("settings");
    expect(ctx).not.toHaveProperty("secrets");
  });

  async function expectRefused({ settings, secrets }: ReturnType<typeof both>, reason: string) {
    const before = new Map(h.config);
    await expect(settings.get("url")).rejects.toThrow(reason);
    await expect(settings.set("url", "changed")).rejects.toThrow(reason);
    await expect(settings.delete("url")).rejects.toThrow(reason);
    await expect(secrets.get("token")).rejects.toThrow(reason);
    await expect(secrets.set("token", "changed")).rejects.toThrow(reason);
    await expect(secrets.delete("token")).rejects.toThrow(reason);
    expect(h.config).toEqual(before);
  }

  it("register ports still require an actor during a hook", async () => {
    const contexts = [FAKE_PACKAGE, OTHER_PACKAGE].map((name) =>
      createExtensionHostContext(name, ["settings", "secrets"]));
    runDevSetup.mockImplementationOnce(async () => {
      for (const ctx of contexts) await expectRefused(ctx, "no organizationId");
      return done;
    });
    await boot();
  });

  const ended = `${FAKE_PACKAGE}: dev setup hook has ended`;

  // red-first-expect: settings.compareAndSet is not a function
  it("a hook changes a setting only if it is unchanged, for the install owner and until it has ended", async () => {
    const key = `ext:${FAKE_PACKAGE}:org-1:url`;
    runDevSetup.mockImplementationOnce(async (ctx) => {
      const { settings } = both(ctx);
      expect(await settings.compareAndSet!("url", null, "first")).toBe(true);
      expect(h.config.get(key)).toBe("first");
      expect(await settings.compareAndSet!("url", "other", "second")).toBe(false);
      expect(h.config).toEqual(new Map([[key, "first"]]));
      return done;
    });
    await boot();
    const { settings } = both(runDevSetup.mock.calls[0][0]);
    await expect(settings.compareAndSet!("url", "first", "late")).rejects.toThrow(ended);
    expect(h.config).toEqual(new Map([[key, "first"]]));
  });

  it("both ports refuse all calls after the hook returns", async () => {
    await boot();
    await expectRefused(both(runDevSetup.mock.calls[0][0]), ended);
  });

  it("both ports refuse all calls after the hook throws", async () => {
    runDevSetup.mockRejectedValueOnce(new Error("hook failed"));
    const result = await runDevAutoSetup();
    expect(result.hooks[0].status.status).toBe("error");
    await expectRefused(both(runDevSetup.mock.calls[0][0]), ended);
  });

  async function checkStartedCalls(throws: boolean) {
    const setting = `ext:${FAKE_PACKAGE}:org-1`;
    const secret = `ext-secret:${FAKE_PACKAGE}:org-1`;
    h.config.set(`${setting}:read`, "blue");
    h.config.set(`${secret}:read`, encryptSecret("green", `${secret}:read`));
    h.config.set(`${setting}:remove`, "old");
    h.config.set(`${secret}:remove`, encryptSecret("old", `${secret}:remove`));
    let settingRead: unknown;
    let secretRead: unknown;
    runDevSetup.mockImplementationOnce(({ settings, secrets }) => {
      void settings?.set("new", "red");
      void settings?.get("read").then((value) => { settingRead = value; });
      void settings?.delete("remove");
      void secrets?.set("new", "yellow");
      void secrets?.get("read").then((value) => { secretRead = value; });
      void secrets?.delete("remove");
      if (throws) throw new Error("hook failed");
      return done;
    });

    const result = await runDevAutoSetup();
    const ports = both(runDevSetup.mock.calls[0][0]);
    expect(result.hooks[0].status.status).toBe(throws ? "error" : done.status);
    expect(settingRead).toBe("blue");
    expect(secretRead).toBe("green");
    expect(h.config.get(`${setting}:new`)).toBe("red");
    const stored = h.config.get(`${secret}:new`) as ReturnType<typeof encryptSecret>;
    expect(decryptSecret(stored, `${secret}:new`)).toBe("yellow");
    expect(h.config.has(`${setting}:remove`)).toBe(false);
    expect(h.config.has(`${secret}:remove`)).toBe(false);
    await expect(ports.settings.set("new", "late")).rejects.toThrow(ended);
  }

  it("the host finishes all six calls when a synchronous hook returns", async () => {
    await checkStartedCalls(false);
  });

  it("the host finishes all six calls when a synchronous hook throws", async () => {
    await checkStartedCalls(true);
  });

  async function checkQueuedCalls(throws: boolean) {
    const url = `ext:${FAKE_PACKAGE}:org-1:url`;
    const token = `ext-secret:${FAKE_PACKAGE}:org-1:token`;
    const stored = encryptSecret("sample", token);
    h.config.set(token, stored);
    let write: Promise<void> | undefined;
    let remove: Promise<void> | undefined;
    runDevSetup.mockImplementationOnce(({ settings, secrets }) => {
      void settings?.set("url", "first");
      queueMicrotask(() => {
        write = settings?.set("url", "late");
        remove = secrets?.delete("token");
      });
      if (throws) throw new Error("hook failed");
      return done;
    });

    const result = await runDevAutoSetup();
    both(runDevSetup.mock.calls[0][0]);
    expect(result.hooks[0].status.status).toBe(throws ? "error" : done.status);
    await expect(write).rejects.toThrow(ended);
    await expect(remove).rejects.toThrow(ended);
    expect(h.config).toEqual(new Map<string, unknown>([[token, stored], [url, "first"]]));
  }

  it("both ports refuse queued calls when a synchronous hook returns", async () => {
    await checkQueuedCalls(false);
  });

  it("both ports refuse queued calls when a synchronous hook throws", async () => {
    await checkQueuedCalls(true);
  });

  it("the host finishes the first write and refuses a later reaction to the hook promise", async () => {
    let second: Promise<void> | undefined;
    runDevSetup.mockImplementationOnce(({ settings }) => {
      const answer = Promise.resolve().then(() => {
        void settings?.set("url", "first");
        return done;
      });
      // Attach after the host has subscribed.
      queueMicrotask(() => {
        void answer.then(() => {
          second = settings?.set("url", "second");
        });
      });
      return answer;
    });

    const result = await runDevAutoSetup();
    both(runDevSetup.mock.calls[0][0]);
    expect(result.hooks[0].status).toEqual(done);
    expect(h.config.get(`ext:${FAKE_PACKAGE}:org-1:url`)).toBe("first");
    await expect(second).rejects.toThrow(ended);
  });

  it("the host calls the answer's own then once and gets the status", async () => {
    const then = vi.fn((resolve: (status: typeof done) => void) => resolve(done));
    runDevSetup.mockImplementationOnce(() => ({ status: "skipped" as const, reason: "pending", then }));
    const result = await runDevAutoSetup();
    both(runDevSetup.mock.calls[0][0]);
    expect(then).toHaveBeenCalledTimes(1);
    expect(result.hooks[0].status).toEqual(done);
  });

  it("a continuation cannot start another call while the host waits", async () => {
    let second: Promise<void> | undefined;
    runDevSetup.mockImplementationOnce(({ settings }) => {
      if (!settings) return done;
      void settings.set("url", "first").then(() => {
        second = settings.set("url", "second");
      });
      return done;
    });
    await runDevAutoSetup();
    both(runDevSetup.mock.calls[0][0]);
    await expect(second).rejects.toThrow(ended);
    expect(h.config.get(`ext:${FAKE_PACKAGE}:org-1:url`)).toBe("first");
  });

  async function checkIgnoredFailure(late: boolean) {
    const unhandled = vi.fn();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    process.on("unhandledRejection", unhandled);
    try {
      runDevSetup.mockImplementationOnce(({ settings }) => {
        if (!late && settings) {
          vi.mocked(readConnectorConfigFromDatabase).mockImplementationOnce(() => {
            throw new Error("private store detail");
          });
          void settings.get("private-key");
        }
        return done;
      });
      const result = await runDevAutoSetup();
      const { settings } = both(runDevSetup.mock.calls[0][0]);
      if (late) void settings.set("private-key", "private-value");
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(unhandled).not.toHaveBeenCalled();
      expect(log.mock.calls).toEqual([[`[dev-auto-setup:${FAKE_PACKAGE}] dev setup port call failed`]]);
      expect(result.hooks[0].status).toEqual(done);
      expect(h.config.size).toBe(0);
    } finally {
      process.off("unhandledRejection", unhandled);
      log.mockRestore();
    }
  }

  it("the host logs a failed call the hook does not await", async () => {
    await checkIgnoredFailure(false);
  });

  it("the host logs a refused call that nobody awaits", async () => {
    await checkIgnoredFailure(true);
  });

  it("each hook sees its own values and the first ports expire before the second hook", async () => {
    GENERATED_DEV_SETUP_MODULES[OTHER_PACKAGE] = GENERATED_DEV_SETUP_MODULES[FAKE_PACKAGE];
    runDevSetup.mockImplementationOnce(async (ctx) => {
      const { settings, secrets } = both(ctx);
      await settings.set("url", "first");
      await secrets.set("token", "first-key");
      expect(await settings.get("url")).toBe("first");
      expect(await secrets.get("token")).toBe("first-key");
      return done;
    });
    runDevSetup.mockImplementationOnce(async (ctx) => {
      await expectRefused(both(runDevSetup.mock.calls[0][0]), ended);
      const { settings, secrets } = both(ctx);
      expect(await settings.get("url")).toBeNull();
      expect(await secrets.get("token")).toBeNull();
      await settings.set("url", "second");
      await secrets.set("token", "second-key");
      expect(await settings.get("url")).toBe("second");
      expect(await secrets.get("token")).toBe("second-key");
      return done;
    });
    await boot();
    expect(runDevSetup).toHaveBeenCalledTimes(2);
  });
});

describe("runDevAutoSetup by install (cinatra#4098)", () => {
  it("development runs the connector hooks", async () => {
    setEnv({ CINATRA_RUNTIME_MODE: "development", NODE_ENV: "test" });
    expect(existsSync(path.join(root, "extensions"))).toBe(false);
    const result = await runDevAutoSetup();
    expect(runDevSetup).toHaveBeenCalledTimes(1);
    expect(result.hooks.map((h) => h.packageName)).toEqual([FAKE_PACKAGE]);
  });

  it("production with the preview profile runs the connector hooks and nothing of the fixture setup", async () => {
    setEnv({ CINATRA_RUNTIME_MODE: "production", NODE_ENV: "production", CINATRA_INSTALL_PROFILE: "preview" });
    const result = await runDevAutoSetup();
    expect(runDevSetup).toHaveBeenCalledTimes(1);
    expect(result.hooks).toEqual([{ packageName: FAKE_PACKAGE, status: { status: "skipped", reason: "unit fake hook" } }]);
    expect(result.connectorPolicies).toEqual({
      status: "skipped",
      reason: "preview instance: connector hooks only, no development fixtures",
    });
    // No fixture account: no password resolved, rotated or retired, no sign-up,
    // and nothing written to the database (reads only).
    expect(resolveDevFixturePassword).not.toHaveBeenCalled();
    expect(rotateDevFixturePassword).not.toHaveBeenCalled();
    expect(retireDevFixturePassword).not.toHaveBeenCalled();
    expect(signUpEmail).not.toHaveBeenCalled();
    const texts = runPostgresQueriesSync.mock.calls.flatMap((call) =>
      ((call[0] as { queries?: Array<{ text?: string }> }).queries ?? []).map((q) => q.text ?? ""),
    );
    expect(texts.some((t) => /\b(INSERT|UPDATE|DELETE)\b/i.test(t))).toBe(false);
    // With no first administrator yet, no owner is pushed and nothing is handed over.
    expect(setDevActorForExternalMcp).toHaveBeenCalledWith(null);
    expect(devReownRefusedFixtureConnection).not.toHaveBeenCalled();
  });

  it("a preview makes the install's connections for the first administrator, before the hooks run", async () => {
    setEnv({ CINATRA_RUNTIME_MODE: "production", NODE_ENV: "production", CINATRA_INSTALL_PROFILE: "preview" });
    h.rows.firstAdministrator = [{ id: "admin-1" }];
    h.rows.member = [{ id: "org-1" }];
    let ownerWhenHookRan: unknown = "not run";
    runDevSetup.mockImplementationOnce(async () => {
      ownerWhenHookRan = setDevActorForExternalMcp.mock.calls.at(-1)?.[0];
      return { status: "skipped" as const, reason: "unit fake hook" };
    });
    await runDevAutoSetup();
    expect(setDevActorForExternalMcp).toHaveBeenCalledWith({ userId: "admin-1", organizationId: "org-1" });
    expect(ownerWhenHookRan).toEqual({ userId: "admin-1", organizationId: "org-1" });
    // No fixture account was left behind: there is nothing to hand over.
    expect(devReownRefusedFixtureConnection).not.toHaveBeenCalled();
  });

  it("a preview hands the fixture account's connection from an earlier development boot to the first administrator", async () => {
    setEnv({ CINATRA_RUNTIME_MODE: "production", NODE_ENV: "production", CINATRA_INSTALL_PROFILE: "preview" });
    h.rows.firstAdministrator = [{ id: "admin-1" }];
    h.rows.member = [{ id: "org-1" }];
    h.rows.fixture = [{ id: "fixture-1" }];
    // The hook that made the connection asks for it through its context.
    let outcome: unknown = "not asked";
    runDevSetup.mockImplementationOnce((async (ctx: { helpers: { reownRefusedFixtureConnection?: (input: unknown) => Promise<unknown> } }) => {
      outcome = await ctx.helpers.reownRefusedFixtureConnection?.({ serverId: "fake-row", checkKey: h.checkKey });
      return { status: "skipped" as const, reason: "unit fake hook" };
    }) as never);
    await runDevAutoSetup();
    expect(outcome).toBe("reowned");
    expect(devReownRefusedFixtureConnection).toHaveBeenCalledTimes(1);
    expect(devReownRefusedFixtureConnection).toHaveBeenCalledWith({
      serverId: "fake-row",
      refusedFixtureUserId: "fixture-1",
      checkKey: h.checkKey,
    });
    // The account itself is only read: its password is never rotated or retired.
    expect(rotateDevFixturePassword).not.toHaveBeenCalled();
    expect(retireDevFixturePassword).not.toHaveBeenCalled();
    expect(runDevSetup).toHaveBeenCalledTimes(1);
  });

  it("production without the preview profile skips the auto-setup", async () => {
    for (const env of [
      { CINATRA_RUNTIME_MODE: "production", NODE_ENV: "production" },
      { CINATRA_RUNTIME_MODE: "production", NODE_ENV: "production", CINATRA_INSTALL_PROFILE: "demo" },
      { NODE_ENV: "production", CINATRA_INSTALL_PROFILE: "preview" },
    ] satisfies Env[]) {
      setEnv(env);
      const result = await runDevAutoSetup();
      expect(result).toEqual({ hooks: [], connectorPolicies: { status: "skipped", reason: "not development" } });
    }
    expect(runDevSetup).not.toHaveBeenCalled();
    expect(runPostgresQueriesSync).not.toHaveBeenCalled();
  });

  it("the fixture-account rule keeps refusing a preview's production runtime", () => {
    const decision = devFixtureSeedingAllowed({
      runtimeMode: "production",
      nodeEnv: "production",
      env: { CINATRA_RUNTIME_MODE: "production", CINATRA_INSTALL_PROFILE: "preview" },
      authBaseUrl: "http://localhost:3000",
      publicBaseUrl: null,
    });
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toBe("runtime");
  });
});
