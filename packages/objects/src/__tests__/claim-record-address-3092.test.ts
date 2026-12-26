/**
 * A TYPE NAMES THE ONE FIELD THAT HOLDS ITS RECORD ADDRESS (cinatra#3092).
 *
 * The inline schema of the claim over a type a pack OWNS may carry the keyword
 * `x-cinatra-record-address`: ONE dotted path into the item's JSON content. The
 * artifact bridge registers the type with it. A path outside the bound (more
 * than three keys, a list index, a property of every object, not one string)
 * registers the type with none.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import * as claims from "../claims";
import { registerParsedArtifactManifest } from "../integration/register-artifact-extensions";
import { objectTypeRegistry } from "../registry";
import type { SemanticArtifactManifest } from "../types";

const KEYWORD = "x-cinatra-record-address";
const PACK = "@fixture-scope/notice-artifact";
const NOTICE = `${PACK}:notice`;
const OTHER_PACK = "@fixture-scope/other-artifact";

function manifest(type: string, declaration?: unknown): SemanticArtifactManifest {
  return {
    accepts: { file: { mimeTypes: ["application/json"] } },
    objectTypes: [
      {
        type,
        claim: "dedicated",
        dispositions: { projection: "artifact-safe", pinnable: true },
        schema: {
          type: "object",
          properties: { title: { type: "string" } },
          additionalProperties: true,
          ...(declaration === undefined ? {} : { [KEYWORD]: declaration }),
        },
      },
    ],
  };
}

const REFUSED: Array<[string, unknown]> = [
  ["two declared fields", ["page.address", "page.other"]],
  ["a map of two fields", { "page.address": true, "page.other": true }],
  ["four keys", "a.b.c.d"],
  ["a list index", "pages.0.address"],
  ["a bracket index", "pages[0].address"],
  ["a prototype key", "page.constructor"],
  ["the prototype accessor", "__proto__.address"],
  ["an empty key", "page..address"],
  ["an empty path", ""],
  ["a number", 3],
];

afterEach(() => {
  vi.restoreAllMocks();
  objectTypeRegistry.removeByPackage(PACK);
  objectTypeRegistry.removeByPackage(OTHER_PACK);
});

describe("the registered type", () => {
  it("carries the path its own pack declares", () => {
    registerParsedArtifactManifest(manifest(NOTICE, "page.address"), PACK);
    // red-first-expect: expected undefined to be 'page.address'
    expect(objectTypeRegistry.resolve(NOTICE)?.recordAddressPath).toBe("page.address");
  });

  it.each(REFUSED)("carries none for %s, and stays registered", (_name, declaration) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    registerParsedArtifactManifest(manifest(NOTICE, declaration), PACK);
    expect(objectTypeRegistry.resolve(NOTICE)?.type).toBe(NOTICE);
    expect(objectTypeRegistry.resolve(NOTICE)?.recordAddressPath).toBeUndefined();
    // red-first-expect: expected false to be true
    expect(warn.mock.calls.some(([line]) => String(line).includes(KEYWORD))).toBe(true);
  });

  it("carries none when a pack claims another pack's type", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    registerParsedArtifactManifest(manifest(NOTICE, "page.address"), PACK);
    registerParsedArtifactManifest(manifest(NOTICE, "page.other"), OTHER_PACK);
    // red-first-expect: expected undefined to be 'page.address'
    expect(objectTypeRegistry.resolve(NOTICE)?.recordAddressPath).toBe("page.address");
  });
});

describe("the read of a path", () => {
  it("takes each step as an own key of a plain object, never a list or an inherited key", () => {
    // red-first-expect: valueAtRecordAddressPath is not a function
    expect(claims.valueAtRecordAddressPath({ page: { address: "x" } }, "page.address")).toBe("x");
    expect(claims.valueAtRecordAddressPath({ page: [{ address: "x" }] }, "page.address")).toBeUndefined();
    expect(claims.valueAtRecordAddressPath({ page: Object.create({ address: "x" }) }, "page.address")).toBeUndefined();
    expect(claims.valueAtRecordAddressPath("text", "page")).toBeUndefined();
    expect(claims.valueAtRecordAddressPath(null, "page")).toBeUndefined();
  });

  it.each(REFUSED)("holds the bound again: %s reads nothing", (_name, path) => {
    const content = { a: { b: { c: { d: "x" } } }, pages: [{ address: "x" }], page: { address: "x" } };
    // red-first-expect: valueAtRecordAddressPath is not a function
    expect(claims.valueAtRecordAddressPath(content, path)).toBeUndefined();
  });
});

describe("the one address rule", () => {
  it("answers the parsed http or https address, and nothing else", () => {
    // red-first-expect: readableAddressHref is not a function
    expect(claims.readableAddressHref("https://ACME.example")).toBe("https://acme.example/");
    expect(claims.readableAddressHref("http://cms.lan:8080/node/7/edit")).toBe("http://cms.lan:8080/node/7/edit");
    for (const raw of [
      `https://${["editor", "pw"].join(":")}@acme.example/edit`,
      "https://editor@acme.example/edit",
      "javascript:alert(1)",
      "data:text/html,hi",
      "/wp-admin/post.php",
      "",
      42,
      null,
      `https://acme.example/${"a".repeat(2048)}`,
    ]) {
      expect(claims.readableAddressHref(raw)).toBeNull();
    }
  });
});
