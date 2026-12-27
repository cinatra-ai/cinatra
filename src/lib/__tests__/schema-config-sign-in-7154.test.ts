// cinatra#7154 — the host resolves what the Connect button of a sign-in needs.
import { describe, expect, it, vi } from "vitest";
import type { SchemaConfigSurface } from "@/lib/extension-schema-config";

vi.mock("server-only", () => ({}));

const frontendConfig = { apiURL: "https://connect.example.com" };
const port = (saved: unknown = null) => ({
  getFrontendConfig: vi.fn(async () => frontendConfig),
  getPrimarySavedConnection: vi.fn(async () => saved),
});
const MODULE = "@/lib/schema-config-sign-in.server";
const resolve = async (surface: SchemaConfigSurface, userId: string | null, nango: unknown) =>
  (await import(/* @vite-ignore */ MODULE)).resolveSchemaConfigSignIn(surface, userId, nango);

const SIGN_IN: SchemaConfigSurface = {
  fields: [{ kind: "text", key: "a", label: "A" }],
  tabs: [
    { id: "more", label: "More", fields: [{ kind: "nango-connect", label: "Connect", connectionKey: "acmeMail" }] },
  ],
};

describe("resolveSchemaConfigSignIn", () => {
  // red-first-expect: Cannot find
  it("names the declared connection key and the person's own saved connection", async () => {
    const none = port();
    expect(await resolve(SIGN_IN, "u1", none)).toEqual({ connectorKey: "acmeMail", frontendConfig });
    expect(none.getPrimarySavedConnection).toHaveBeenCalledWith("acmeMail", { scope: "user", userId: "u1" });
    expect(await resolve(SIGN_IN, "u1", port({ connectionId: "c1", email: "ada@example.com" }))).toEqual({
      connectorKey: "acmeMail", frontendConfig, connectionId: "c1",
    });
  });

  // red-first-expect: Cannot find
  it("resolves nothing without a sign-in field, a person or an answering connection service", async () => {
    const unused = port();
    expect(await resolve({ fields: [{ kind: "text", key: "a", label: "A" }] }, "u1", unused)).toBeUndefined();
    expect(await resolve(SIGN_IN, null, unused)).toBeUndefined();
    expect(unused.getFrontendConfig).not.toHaveBeenCalled();
    const failing = { ...port(), getFrontendConfig: async () => { throw new Error("not registered"); } };
    expect(await resolve(SIGN_IN, "u1", failing)).toBeUndefined();
  });
});
