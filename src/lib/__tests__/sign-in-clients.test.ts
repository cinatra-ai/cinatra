// Sign-in with a client that a connector supplies, driven through the real
// Better Auth library (its in-memory store, no database, no outside call).
//
// The connector registers its client after Better Auth has built its context,
// as it does at boot. So the client has to be looked up when a request needs it.
//
// The module is loaded before each case and not at the top, so that without it
// every case fails by itself.
// red-first-expect: Cannot find package '@/lib/sign-in-clients'

import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import {
  __resetCapabilityRegistry,
  registerCapabilityProvider,
} from "@/lib/extension-capabilities-registry";

type Client = { clientId: string; clientSecret: string; redirectUri?: string };

const BASE = "http://localhost:3000";
const PERSON = { email: "ada@example.test", password: "correct-horse-battery", name: "Ada" };
const SECRET_IN_ERROR = "SYNTHETIC-SECRET-IN-ERROR";

let connectorSignInMethods: typeof import("@/lib/sign-in-clients").connectorSignInMethods;
let listSignInMethods: typeof import("@/lib/sign-in-clients").listSignInMethods;

function buildAuth() {
  return betterAuth({
    baseURL: BASE,
    secret: "sign-in-clients-test-secret-0123456789",
    database: memoryAdapter({ user: [], session: [], account: [], verification: [] }),
    emailAndPassword: { enabled: true },
    rateLimit: { enabled: false },
    logger: { disabled: true },
    plugins: [connectorSignInMethods()],
  });
}
type Auth = ReturnType<typeof buildAuth>;

function supply(signInId: string, readClient: () => Promise<Client | null>, packageName = `@example/${signInId}`) {
  registerCapabilityProvider("sign-in-client", { packageName, impl: { signInId, readClient } });
}

function post(auth: Auth, path: string, body: unknown): Promise<Response> {
  return auth.handler(
    new Request(`${BASE}/api/auth${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: BASE },
      body: JSON.stringify(body),
    }),
  );
}

async function startSignIn(auth: Auth, provider: string) {
  const response = await post(auth, "/sign-in/social", { provider, callbackURL: "/" });
  const body = (await response.json()) as { url?: string; message?: string };
  return { response, body, query: body.url ? new URL(body.url).searchParams : null };
}

const cookiesOf = (response: Response) =>
  response.headers.getSetCookie().map((cookie) => cookie.split(";")[0]).join("; ");

/** What the console was asked to print, as it prints it: an error with its message and its causes. */
let printed: string[];

beforeEach(async () => {
  ({ connectorSignInMethods, listSignInMethods } = await import("@/lib/sign-in-clients"));
  __resetCapabilityRegistry();
  printed = [];
  for (const method of ["debug", "error", "info", "log", "trace", "warn"] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      printed.push(args.map((arg) => inspect(arg, { depth: null })).join(" "));
    });
  }
});

afterEach(() => {
  __resetCapabilityRegistry();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("a sign-in method whose client a connector supplies", () => {
  // Breaks when starting up reads a client, also when its answer is not used.
  it("is not read while the auth context is built", async () => {
    const read = vi.fn(async () => ({ clientId: "id-1", clientSecret: "secret-1" }));
    supply("google", read);

    const auth = buildAuth();
    await auth.$context;
    expect(read).not.toHaveBeenCalled();

    expect((await startSignIn(auth, "google")).response.status).toBe(200);
    expect(read).toHaveBeenCalled();
  });

  // Breaks when the client is read while the context is built again.
  it("works for a client registered after the auth context was built", async () => {
    const auth = buildAuth();
    await auth.$context;
    supply("google", async () => ({ clientId: "id-1", clientSecret: "secret-1" }));

    const { response, query } = await startSignIn(auth, "google");

    expect(response.status).toBe(200);
    expect(query?.get("client_id")).toBe("id-1");
  });

  // Breaks when the callback address or the scopes of the sign-in move.
  it("keeps Better Auth's callback address and scopes", async () => {
    const auth = buildAuth();
    supply("google", async () => ({ clientId: "id-1", clientSecret: "secret-1" }));

    const { query } = await startSignIn(auth, "google");

    expect(query?.get("redirect_uri")).toBe(`${BASE}/api/auth/callback/google`);
    expect(query?.get("scope")?.split(" ").sort()).toEqual(["email", "openid", "profile"]);
  });

  it("uses the redirect address of the client when the connector states one", async () => {
    const auth = buildAuth();
    const redirectUri = "https://app.example.test/api/auth/callback/google";
    supply("google", async () => ({ clientId: "id-1", clientSecret: "secret-1", redirectUri }));

    const { query } = await startSignIn(auth, "google");

    expect(query?.get("redirect_uri")).toBe(redirectUri);
  });

  // Breaks when anybody keeps the first client in a variable or a cache.
  it("uses a changed client, id and secret, from the next request on", async () => {
    const auth = buildAuth();
    let client: Client = { clientId: "id-old", clientSecret: "secret-old" };
    supply("google", async () => client);
    const tokenRequests: string[] = [];
    vi.stubGlobal("fetch", async (_url: unknown, init?: { body?: unknown }) => {
      tokenRequests.push(String(init?.body ?? ""));
      return new Response(JSON.stringify({ error: "invalid_grant" }), {
        status: 400,
        headers: { "content-type": "application/json" },
      });
    });

    expect((await startSignIn(auth, "google")).query?.get("client_id")).toBe("id-old");
    client = { clientId: "id-new", clientSecret: "secret-new" };
    const second = await startSignIn(auth, "google");
    expect(second.query?.get("client_id")).toBe("id-new");

    const callback = await auth.handler(
      new Request(
        `${BASE}/api/auth/callback/google?code=a-code&state=${encodeURIComponent(second.query?.get("state") ?? "")}`,
        { headers: { cookie: cookiesOf(second.response) } },
      ),
    );

    expect(callback.status).toBe(302);
    expect(tokenRequests).toHaveLength(1);
    const sent = tokenRequests[0];
    expect(sent).toContain("secret-new");
    expect(sent).not.toContain("secret-old");
  });

  // Breaks when two requests share one provider object or one pending read.
  it("keeps two sign-ins at the same time apart when the client changes between them", async () => {
    const auth = buildAuth();
    await auth.$context;
    let releaseFirst: (client: Client) => void = () => undefined;
    const firstRead = new Promise<Client>((resolve) => {
      releaseFirst = resolve;
    });
    const read = vi
      .fn<() => Promise<Client | null>>()
      .mockImplementationOnce(() => firstRead)
      .mockImplementation(async () => ({ clientId: "id-new", clientSecret: "secret-new" }));
    supply("google", read);

    const first = startSignIn(auth, "google");
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
    const second = await startSignIn(auth, "google");
    releaseFirst({ clientId: "id-old", clientSecret: "secret-old" });
    const firstDone = await first;

    expect(second.query?.get("client_id")).toBe("id-new");
    expect(firstDone.query?.get("client_id")).toBe("id-old");
    expect(firstDone.query?.get("state")).not.toBe(second.query?.get("state"));
  });
});

describe("a client that cannot be read", () => {
  const failingRead = async () => {
    throw new Error(SECRET_IN_ERROR, { cause: new Error(SECRET_IN_ERROR) });
  };

  // Breaks when a failed read is let through to the context or to another road.
  it("refuses only its own sign-in: email sign-in and the session go on", async () => {
    supply("google", failingRead);
    const auth = buildAuth();

    const signUp = await post(auth, "/sign-up/email", PERSON);
    expect(signUp.status).toBe(200);
    const signIn = await post(auth, "/sign-in/email", { email: PERSON.email, password: PERSON.password });
    expect(signIn.status).toBe(200);

    const refused = await startSignIn(auth, "google");
    expect(refused.response.status).toBe(503);
    expect(JSON.stringify(refused.body)).not.toContain(SECRET_IN_ERROR);
    expect(printed.join("\n")).not.toContain(SECRET_IN_ERROR);

    const session = await auth.handler(
      new Request(`${BASE}/api/auth/get-session`, { headers: { cookie: cookiesOf(signIn) } }),
    );
    expect(((await session.json()) as { user: { email: string } }).user.email).toBe(PERSON.email);
  });

  it("does not touch another sign-in method, before or after it in the list", async () => {
    supply("google", failingRead);
    supply("discord", async () => ({ clientId: "discord-id", clientSecret: "discord-secret" }));
    supply("twitch", async () => ({ clientId: "twitch-id", clientSecret: "twitch-secret" }));
    const auth = buildAuth();

    expect((await startSignIn(auth, "discord")).query?.get("client_id")).toBe("discord-id");
    expect((await startSignIn(auth, "twitch")).query?.get("client_id")).toBe("twitch-id");
    expect((await listSignInMethods()).sort()).toEqual(["discord", "twitch"]);
  });

  // Breaks when the error itself, or its cause, is handed to the console.
  it("is logged without the error message", async () => {
    supply("google", failingRead);

    expect(await listSignInMethods()).toEqual([]);

    const logged = printed.join("\n");
    expect(logged).toContain("google");
    expect(logged).not.toContain(SECRET_IN_ERROR);
  });
});

describe("the sign-in methods the form offers", () => {
  it("are none without a connector, and the sign-in answers as for an unknown method", async () => {
    expect(await listSignInMethods()).toEqual([]);
    expect((await startSignIn(buildAuth(), "google")).response.status).toBe(404);
  });

  // Breaks when the button appears for a client that cannot sign anybody in.
  it("leave out an incomplete client, a malformed provider and a name Better Auth does not know", async () => {
    supply("google", async () => ({ clientId: "id-1", clientSecret: "" }));
    supply("github", async () => null);
    supply("no-such-method", async () => ({ clientId: "id", clientSecret: "secret" }));
    supply("constructor", async () => ({ clientId: "id", clientSecret: "secret" }));
    registerCapabilityProvider("sign-in-client", { packageName: "@example/shapeless", impl: { signInId: "gitlab" } });

    expect(await listSignInMethods()).toEqual([]);
  });

  // Breaks when a truthy value is enough to count as a credential.
  it.each([
    ["a blank id", { clientId: "  ", clientSecret: "secret-1" }],
    ["a blank secret", { clientId: "id-1", clientSecret: " \t\n" }],
    ["an id that is no text", { clientId: 42, clientSecret: "secret-1" }],
    ["a secret that is no text", { clientId: "id-1", clientSecret: { value: "secret-1" } }],
  ])("leave out a client with %s, and its sign-in answers as for an unknown method", async (_name, client) => {
    supply("google", async () => client as unknown as Client);

    expect(await listSignInMethods()).toEqual([]);
    expect((await startSignIn(buildAuth(), "google")).response.status).toBe(404);
  });

  it("name every method with a complete client", async () => {
    supply("google", async () => ({ clientId: "id-1", clientSecret: "secret-1" }));

    expect(await listSignInMethods()).toEqual(["google"]);
  });
});
