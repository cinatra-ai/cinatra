/**
 * The asking side of the indexer's key request (cinatra#5114), against the
 * application's own route handler with the real sealing codec.
 */
// red-first-expect: askApplicationForIndexerKey is not a function
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const readIndexerKey = vi.hoisted(() => vi.fn());
vi.mock("@/lib/knowledge-graph-indexer-key", () => ({ readIndexerKey }));

import { GET } from "@/app/api/knowledge-graph/indexer-key/route";
import { askApplicationForIndexerKey } from "@/lib/indexer-request";

const KEY = "fake-indexer-key-5114";

/** The application: the request reaches its handler, and what crosses is kept. */
const crossed: string[] = [];
const application: typeof fetch = async (address, init) => {
  const request = new Request(address as URL, init);
  const response = await GET(request);
  crossed.push(request.url, request.headers.get("x-cinatra-indexer-request") ?? "", await response.clone().text());
  return response;
};

beforeEach(() => {
  vi.stubEnv("CINATRA_ENCRYPTION_KEY", "ab".repeat(32));
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "");
  vi.stubEnv("BETTER_AUTH_URL", "");
  readIndexerKey.mockReset();
  crossed.length = 0;
});
afterEach(() => vi.unstubAllEnvs());

describe("askApplicationForIndexerKey", () => {
  it.each(["openai", "example-provider"])("takes the saved key of %s, which crosses only sealed", async (provider) => {
    readIndexerKey.mockResolvedValue({ state: "configured", provider, key: KEY });

    expect(await askApplicationForIndexerKey(application)).toEqual({ state: "configured", provider, key: KEY });
    expect(crossed[0]).toBe("http://localhost:3000/api/knowledge-graph/indexer-key");
    expect(crossed.join("\\n")).not.toContain(KEY);
  });

  it("takes the answer that nothing is saved", async () => {
    readIndexerKey.mockResolvedValue({ state: "absent", provider: null });

    expect(await askApplicationForIndexerKey(application)).toEqual({ state: "absent", provider: null });
  });

  it("says that the application is not running when nothing answers", async () => {
    const nothing: typeof fetch = async () => {
      throw new TypeError("fetch failed");
    };

    expect(await askApplicationForIndexerKey(nothing)).toEqual({ state: "not-running" });
  });

  it("takes no answer from an application that cannot read the key", async () => {
    readIndexerKey.mockRejectedValue(new Error("The indexer key could not be read."));

    expect(await askApplicationForIndexerKey(application)).toEqual({ state: "unreadable" });
  });

  it("takes no answer that is not sealed for this question", async () => {
    const other: typeof fetch = async () => Response.json({ state: "configured", provider: "openai", key: KEY });

    expect(await askApplicationForIndexerKey(other)).toEqual({ state: "unreadable" });
  });
});
