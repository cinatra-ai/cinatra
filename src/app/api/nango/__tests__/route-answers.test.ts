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
    readConnectionIdentity: async () => null, mayManageConnector: async () => true,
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

  // Each status that the gateway can name, and the one a refusal is answered with.
  const STATUSES: [status: number | undefined, isError: boolean, refusedWith: number][] = [
    [undefined, false, 400], [200, false, 400], [201, false, 400],
    [302, true, 400], [400, true, 400], [401, true, 401], [409, true, 409], [500, true, 500], [503, true, 503], [599, true, 599], [600, true, 400],
  ];
  // Each error text that the body can hold, and the one that is answered.
  const TEXTS: [what: string, body: object, text: string][] = [
    ["there", { error: "Not today." }, "Not today."],
    ["empty", { error: "" }, otherwise],
    ["blank", { error: " \n\t" }, otherwise],
    ["missing", {}, otherwise],
    ["no text", { error: more.connection }, otherwise],
    ["null", { error: null }, otherwise],
  ];
  // The field of a success, and what is none.
  const FIELDS: [what: string, body: object, isDone: boolean][] = [
    ["there", done, true],
    ["missing", {}, false],
    ["another value", Object.fromEntries(Object.keys(done).map((name) => [name, more.connection])), false],
    ["empty", Object.fromEntries(Object.keys(done).map((name) => [name, ""])), false],
    ["blank", Object.fromEntries(Object.keys(done).map((name) => [name, " "])), false],
  ];

  it.each(STATUSES)("reads the status first: %s, whatever the body holds", async (status, isError, refusedWith) => {
    for (const [text, error, answered] of TEXTS) {
      for (const [field, success, isDone] of FIELDS) {
        result = { ...(status !== undefined && { status }), body: { ...more, ...error, ...success } };
        const answer = isDone && !isError ? { status: 200, body: answers } : { status: refusedWith, body: { error: answered } };
        expect({ text, field, ...(await answerOf(route)) }).toStrictEqual({ text, field, ...answer });
      }
    }
  });
});

describe("the save answers with the connection's id only", () => {
  it("registers nothing where the status is an error, also when the body says that it is saved", async () => {
    result = { status: 500, body: { ...more, success: true } };
    expect(await answerOf(save)).toStrictEqual({ status: 500, body: { error: "Unable to save the connection." } });
    expect(registered.ids).toEqual([]);
  });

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
