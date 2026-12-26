import { beforeEach, expect, it, vi } from "vitest";

// Opening registration waits more than ten seconds. A connection the setup used
// before that wait has been idle too long by then: the server closes it, and the
// next request on it can end in ECONNRESET. The setup must therefore wait first
// and send its requests afterwards. It must not hide a server that is really gone.
//
// red-first-expect: apiRequestContext.post: read ECONNRES

type SetupBody = (fixtures: { request: unknown; baseURL: string }) => Promise<void>;
const world = vi.hoisted(() => ({
  setup: undefined as unknown,
  connectionInUse: false,
  connectionStale: false,
}));

vi.mock("@playwright/test", () => ({
  test: (_title: string, body: unknown) => {
    world.setup = body;
  },
  expect,
}));
vi.mock("../probes", () => ({ DATABASE_URL: "postgresql://unused", SCHEMA: "unused" }));
vi.mock("../../open-registration", () => ({
  openRegistrationForFixtures: async () => {
    if (world.connectionInUse) world.connectionStale = true;
  },
}));
// The step after the sign-up opens the database; it ends the run here.
vi.mock("pg", () => ({
  Client: class {
    connect() {
      return Promise.reject(new Error("the setup got past the sign-up"));
    }
  },
}));

const HEADERS = { "content-type": "application/json" };
let signUps = 0;

/** One kept-alive connection; `signUpFails` is a server that is gone by the sign-up. */
function fakeRequest({ signUpFails }: { signUpFails: boolean }) {
  return {
    post: async (_path: string, { data }: { data: Record<string, unknown> }) => {
      const isSignUp = "email" in data;
      if (isSignUp) signUps += 1;
      if (world.connectionStale || (isSignUp && signUpFails)) {
        world.connectionStale = false;
        throw new Error("apiRequestContext.post: read ECONNRESET");
      }
      world.connectionInUse = true;
      return { status: () => (isSignUp ? 200 : 400), headers: () => HEADERS };
    },
  };
}

async function runSetup(options: { signUpFails: boolean }): Promise<void> {
  await import("../auth.setup");
  await (world.setup as SetupBody)({
    request: fakeRequest(options),
    baseURL: "http://localhost:3126",
  });
}

beforeEach(() => {
  signUps = 0;
  world.connectionInUse = false;
  world.connectionStale = false;
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});

it("signs up on a connection that did not sit idle through the registration wait", async () => {
  await expect(runSetup({ signUpFails: false })).rejects.toThrow("the setup got past the sign-up");
  expect(signUps).toBe(1);
});

it("fails on the first sign-up when the server is gone", async () => {
  await expect(runSetup({ signUpFails: true })).rejects.toThrow("read ECONNRESET");
  expect(signUps).toBe(1);
});
