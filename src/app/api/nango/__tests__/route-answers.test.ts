// What the routes of the connection service answer. Each names the fields of its answer itself, on every
// exit: whatever else the gateway hands back stays on the server. The gateway is a double that hands back
// made-up values beside the fields a route knows.
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/auth-session", () => ({
  getAuthSession: async () => ({ user: { id: "me" } }),
  isPlatformAdmin: () => true,
  resolveOrgRoleForSession: async () => "org_admin",
}));
vi.mock("@/lib/register-connection-ownership-readers", () => ({}));
const registered = vi.hoisted(() => ({ ids: [] as string[], conflict: false }));
vi.mock("@/lib/connection-identity-seam", () => {
  class ConnectionIdentityConflictError extends Error {}
  return {
    ConnectionIdentityConflictError,
    registerSavedConnectionIdentity: async ({ connectionId }: { connectionId: string }) => {
      if (registered.conflict) throw new ConnectionIdentityConflictError("Somebody else has this connection.");
      registered.ids.push(connectionId);
    },
  };
});
vi.mock("@cinatra-ai/extensions/connection-identity-store", () => ({ readNangoConnectionByNaturalKey: async () => null }));

import { NANGO_SYSTEM_CAPABILITY } from "@cinatra-ai/sdk-extensions/internal";
import {
  __resetCapabilityRegistry,
  registerCapabilityProvider,
  setConnectionOwnershipReaders,
} from "@/lib/extension-capabilities-registry";
import { POST as save } from "../connections/save/route";
import { POST as session } from "../connect/session/route";
import { POST as webhook } from "../webhook/route";

type Result = { status?: number; body: Record<string, unknown> };
let result: Result;

beforeEach(() => {
  registered.ids = [];
  registered.conflict = false;
  setConnectionOwnershipReaders({
    listConnectorRecords: async () => [{ packageName: "@example-org/made-up-chat", kind: "connector", status: "active", connectorConnectionDeclaration: { connectionKeys: ["chat"] } }],
    readConnectionIdentity: async () => null,
  });
  __resetCapabilityRegistry();
  registerCapabilityProvider(NANGO_SYSTEM_CAPABILITY, {
    packageName: "@example-org/made-up-gateway",
    impl: {
      isNangoConfigured: () => true, getNangoStatus: () => ({ status: "connected", detail: "" }), getNangoSettings: () => ({}),
      providerConfigKeys: { chat: "made-up-chat" }, connectorDefinitions: { chat: { key: "chat" } }, listSavedNangoConnections: () => [],
      ...Object.fromEntries(["handleNangoConnectionSaveRequest", "handleNangoConnectSessionRequest", "handleNangoWebhookRequest"]
        .map((member) => [member, async () => result])),
    },
  });
});

const asked = { connectorKey: "chat", providerConfigKey: "made-up-chat", connectionId: "c-1" };
async function answerOf(route: (request: Request) => Promise<Response>, body: object = asked) {
  const response = await route(new Request("http://localhost/api", { method: "POST", body: JSON.stringify(body) }));
  return { status: response.status, body: await response.json() };
}

const more = {
  code: "made-up-code", detail: "made-up detail",
  connection: { connection_id: "c-1", credentials: { type: "OAUTH2", access_token: "made-up-key", raw: { refresh_token: "made-up-second-key" } }, metadata: { note: "made-up note" } },
};

const ROUTES = [
  { name: "the save", route: save, done: { success: true }, answers: { success: true, connectionId: "c-1" }, otherwise: "Unable to save the connection." },
  { name: "the start of a login", route: session, done: { sessionToken: "made-up-session" }, answers: { sessionToken: "made-up-session" }, otherwise: "Unable to start the connection flow." },
  { name: "the provider's callback", route: webhook, done: { ok: true }, answers: { ok: true }, otherwise: "The callback was not processed." },
];

describe.each(ROUTES)("$name", ({ route, done, answers, otherwise }) => {
  it("answers with its own fields only", async () => {
    result = { body: { ...more, ...done } };
    expect(await answerOf(route)).toStrictEqual({ status: 200, body: answers });
  });

  it("answers a refusal with the error text and the status only", async () => {
    result = { status: 401, body: { ...more, error: "Not today." } };
    expect(await answerOf(route)).toStrictEqual({ status: 401, body: { error: "Not today." } });
  });

  it("answers a refusal that has no text, or something else in its place, with a text of its own", async () => {
    for (const error of [undefined, more.connection]) {
      result = { body: { ...more, error } };
      expect(await answerOf(route)).toStrictEqual({ status: 400, body: { error: otherwise } });
    }
  });
});

describe("the save answers with the connection's id only", () => {
  it("takes the id that the gateway names, and registers the connection under it", async () => {
    result = { body: { success: true, connection: { ...more.connection, connectionId: "c-2" } } };
    expect(await answerOf(save)).toStrictEqual({ status: 200, body: { success: true, connectionId: "c-2" } });
    expect(registered.ids).toEqual(["c-2"]);
  });

  it("names no id where neither the gateway nor the request has one as a text", async () => {
    result = { body: { success: true, connection: { ...more.connection, connectionId: more.connection } } };
    expect(await answerOf(save, { ...asked, connectionId: { made: "up" } })).toStrictEqual({ status: 200, body: { success: true } });
    expect(registered.ids).toEqual([]);
  });

  // red-first-pin: answers with the reason where somebody else has the connection
  it("answers with the reason where somebody else has the connection", async () => {
    registered.conflict = true;
    result = { body: { ...more, success: true } };
    expect(await answerOf(save)).toStrictEqual({ status: 409, body: { error: "Somebody else has this connection." } });
  });
});
