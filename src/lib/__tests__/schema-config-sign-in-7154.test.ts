// cinatra#7154 — the host resolves what the Connect button of a sign-in needs.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SchemaConfigSurface } from "@/lib/extension-schema-config";

vi.mock("server-only", () => ({}));
const nango = vi.hoisted(() => ({ current: null as unknown }));
vi.mock("@/lib/nango-system", () => ({ getNangoSystem: () => nango.current }));

const primary = vi.fn();
const MODULE = "@/lib/schema-config-sign-in.server";
const resolve = async (surface: SchemaConfigSurface, userId: string | null) =>
  (await import(/* @vite-ignore */ MODULE)).resolveSchemaConfigSignIn(surface, userId);

const signInSurface = (providerConfigKey: string): SchemaConfigSurface => ({
  fields: [{ kind: "text", key: "a", label: "A" }],
  tabs: [{ id: "more", label: "More", fields: [{ kind: "nango-connect", label: "Connect", providerConfigKey }] }],
});

beforeEach(() => {
  primary.mockReset().mockReturnValue(null);
  nango.current = {
    providerConfigKeys: { other: "acme-other", acmeMail: "acme-mail" },
    getNangoFrontendConfig: () => ({ apiURL: "https://connect.example.com" }),
    getPrimarySavedNangoConnection: primary,
  };
});

describe("resolveSchemaConfigSignIn", () => {
  // red-first-expect: Cannot find
  it("names the connection key of the integration and the person's own connection", async () => {
    const frontendConfig = { apiURL: "https://connect.example.com" };
    expect(await resolve(signInSurface("acme-mail"), "u1")).toEqual({ connectorKey: "acmeMail", frontendConfig });
    expect(primary).toHaveBeenCalledWith("acmeMail", { scope: "user", userId: "u1" });
    primary.mockReturnValue({ connectionId: "c1", email: "ada@example.com" });
    expect(await resolve(signInSurface("acme-mail"), "u1")).toEqual({
      connectorKey: "acmeMail", frontendConfig, connectionId: "c1",
    });
  });

  // red-first-expect: Cannot find
  it("resolves nothing without a sign-in field, a person, a known integration or a connection service", async () => {
    expect(await resolve({ fields: [{ kind: "text", key: "a", label: "A" }] }, "u1")).toBeUndefined();
    expect(await resolve(signInSurface("acme-mail"), null)).toBeUndefined();
    expect(await resolve(signInSurface("acme-unknown"), "u1")).toBeUndefined();
    nango.current = null;
    expect(await resolve(signInSurface("acme-mail"), "u1")).toBeUndefined();
    expect(primary).not.toHaveBeenCalled();
  });
});
