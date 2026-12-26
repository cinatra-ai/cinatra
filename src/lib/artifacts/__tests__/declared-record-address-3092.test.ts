// THE RECORD ADDRESS OF ONE REVIEWED ITEM (cinatra#3092): which revision is
// read, which field of it, and everything that names no address. The type below
// is made up; the revision and the blob are injected.
//
// The module is new with cinatra#3092 and is loaded inside each test, so before
// the change the file loads and each test fails on the missing module.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { objectTypeRegistry } from "@cinatra-ai/objects/registry";
import { registerParsedArtifactManifest } from "@cinatra-ai/objects/register-artifact-extensions";

const MODULE = "../declared-record-address";
const load = async () => (await import(/* @vite-ignore */ MODULE)) as typeof import("../declared-record-address");

const PACK = "@fixture-scope/notice-artifact";
const TYPE = `${PACK}:notice`;
const RECORD = "https://acme.example/wp-admin/post.php?post=42&action=edit";
const OTHER = "https://acme.example/wp-admin/post.php?post=7&action=edit";
const CAP = 256 * 1024;

function declare(declaration?: unknown) {
  registerParsedArtifactManifest(
    {
      accepts: { file: { mimeTypes: ["application/json"] } },
      objectTypes: [
        {
          type: TYPE,
          claim: "dedicated",
          dispositions: { projection: "artifact-safe", pinnable: true },
          schema: {
            type: "object",
            properties: { title: { type: "string" } },
            additionalProperties: true,
            ...(declaration === undefined ? {} : { "x-cinatra-record-address": declaration }),
          },
        },
      ],
    },
    PACK,
  );
}

/** Reads revision `rev` out of a store of revisions, as the header does. */
async function read(
  store: Record<string, { text: string; mime?: string; sizeBytes?: number }>,
  rev = "rev-reviewed",
  liveOnly = true,
) {
  const { readDeclaredRecordAddress } = await load();
  const reads: unknown[] = [];
  const address = await readDeclaredRecordAddress(
    { orgId: "org-1", objectType: TYPE, artifactId: "art-1", representationRevisionId: rev, liveOnly },
    {
      resolveRevision: (input) => {
        reads.push(["resolve", input]);
        const held = store[input.representationRevisionId];
        return held
          ? { mime: held.mime ?? "application/json", sizeBytes: held.sizeBytes ?? Buffer.byteLength(held.text) }
          : null;
      },
      readerFor: (bound) => ({
        readPinnedSubstance: async (input) => {
          reads.push(["read", bound, input]);
          return { class: "text", text: store[input.representationRevisionId]!.text };
        },
      }),
    },
  );
  return { address, reads };
}

const item = (cmsAddress: unknown, more: Record<string, unknown> = {}) =>
  JSON.stringify({ page: { title: "About", address: "https://acme.example/about", cmsAddress }, ...more });

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  objectTypeRegistry.removeByPackage(PACK);
  vi.restoreAllMocks();
});

describe("the one declared field of the reviewed revision", () => {
  it("answers the address at the declared path", async () => {
    declare("page.cmsAddress");
    // red-first-expect: Cannot find module
    expect((await read({ "rev-reviewed": { text: item(RECORD) } })).address).toBe(RECORD);
  });

  it("answers the REVIEWED revision's address when a newer revision names another", async () => {
    declare("page.cmsAddress");
    const store = { "rev-reviewed": { text: item(RECORD) }, "rev-newest": { text: item(OTHER) } };
    // red-first-expect: Cannot find module
    const { address, reads } = await read(store);
    expect(address).toBe(RECORD);
    expect(JSON.stringify(reads)).not.toContain("rev-newest");
  });

  it("answers the item's own address among more than 64 others in its content", async () => {
    declare("page.cmsAddress");
    const excerpts = Array.from({ length: 80 }, (_, i) => ({ cmsAddress: `https://acme.example/edit/${i}` }));
    // red-first-expect: Cannot find module
    expect((await read({ "rev-reviewed": { text: item(RECORD, { excerpts }) } })).address).toBe(RECORD);
  });

  it("reads the settled revision under the historical bound, the pending one live", async () => {
    declare("page.cmsAddress");
    const store = { "rev-reviewed": { text: item(RECORD) } };
    // red-first-expect: Cannot find module
    for (const liveOnly of [true, false]) {
      const { reads } = await read(store, "rev-reviewed", liveOnly);
      expect(reads).toMatchObject([["resolve", { liveOnly }], ["read", { liveOnly }, { contentClass: "text" }]]);
    }
  });
});

describe("no address", () => {
  it("for a type that declares none, and its content is not read", async () => {
    declare();
    // red-first-expect: Cannot find module
    expect(await read({ "rev-reviewed": { text: item(RECORD) } })).toEqual({ address: null, reads: [] });
  });

  it.each([
    ["two declared fields", ["page.cmsAddress", "page.address"]],
    ["a list index", "pages.0.cmsAddress"],
    ["a prototype key", "page.constructor"],
  ])("for %s", async (_name, declaration) => {
    declare(declaration);
    // red-first-expect: Cannot find module
    const { address, reads } = await read({
      "rev-reviewed": { text: item(RECORD, { pages: [{ cmsAddress: RECORD }] }) },
    });
    expect(address).toBeNull();
    expect(reads).toEqual([]);
  });

  it("for a path outside the bound on a type registered by code that skipped the parse", async () => {
    declare("page.cmsAddress");
    const definition = objectTypeRegistry.resolve(TYPE)!;
    vi.spyOn(objectTypeRegistry, "resolve").mockReturnValue({ ...definition, recordAddressPath: "a.b.c.d" });
    // red-first-expect: Cannot find module
    const text = JSON.stringify({ a: { b: { c: { d: RECORD } } } });
    expect((await read({ "rev-reviewed": { text } })).address).toBeNull();
  });

  it("for content over the text cap, by its recorded size or by what the store held", async () => {
    declare("page.cmsAddress");
    const text = item(RECORD, { filler: "a".repeat(CAP) });
    // red-first-expect: Cannot find module
    const recorded = await read({ "rev-reviewed": { text } });
    expect(recorded.address).toBeNull();
    expect(recorded.reads).toHaveLength(1);
    expect((await read({ "rev-reviewed": { text, sizeBytes: 10 } })).address).toBeNull();
  });

  it("for content that is not JSON, by its kind or by its text", async () => {
    declare("page.cmsAddress");
    // red-first-expect: Cannot find module
    expect((await read({ "rev-reviewed": { text: item(RECORD), mime: "text/markdown" } })).address).toBeNull();
    expect((await read({ "rev-reviewed": { text: `{"page": ` } })).address).toBeNull();
  });

  it("for a missing field, a value that is no address, and an address with credentials", async () => {
    declare("page.cmsAddress");
    // red-first-expect: Cannot find module
    for (const value of [
      undefined,
      null,
      7,
      "javascript:alert(1)",
      "/wp-admin/post.php",
      `https://${["editor", "pw"].join(":")}@acme.example/edit`,
    ]) {
      expect((await read({ "rev-reviewed": { text: item(value) } })).address).toBeNull();
    }
  });

  it("for a revision that does not resolve", async () => {
    declare("page.cmsAddress");
    // red-first-expect: Cannot find module
    expect((await read({})).address).toBeNull();
  });
});
