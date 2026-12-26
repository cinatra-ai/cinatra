/**
 * A TYPE DECLARES ITS PUBLISHED FIELDS (cinatra#6401).
 *
 * The inline schema of the claim over a type a pack OWNS may carry the keyword
 * `x-cinatra-published`, a map from a field name to its kind (`text` or
 * `address`). The artifact bridge registers the type with those fields, and
 * the artifact read returns exactly them. The declaration has a bound: a flat
 * field name, a property of the same schema with `"type": "string"`, a known
 * kind, at most sixteen fields. A declaration outside the bound registers the
 * type with no published fields; a claim over another package's type never
 * declares any.
 *
 * Every package and type below is under a fixture scope. The suite removes its
 * fixture packages' registrations with `removeByPackage`.
 *
 *   cd packages/objects && pnpm exec vitest run src/__tests__/claim-published-fields-6401.test.ts
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  parseClaimPublishedFields,
  PUBLISHED_FIELDS_MAX,
  CLAIM_PUBLISHED_FIELDS_KEYWORD,
} from "../claims";
import { objectTypeRegistry } from "../registry";
import { registerParsedArtifactManifest } from "../integration/register-artifact-extensions";
import type { SemanticArtifactManifest } from "../types";

const PACK = "@fixture-scope/notice-artifact";
const NOTICE = `${PACK}:notice`;
const OTHER_PACK = "@fixture-scope/other-artifact";

function noticeSchema(declaration?: unknown, extraProperties: Record<string, unknown> = {}) {
  return {
    type: "object",
    properties: {
      title: { type: "string" },
      noticePostedUrl: { type: "string" },
      noticePostedId: { type: "string" },
      ...extraProperties,
    },
    additionalProperties: true,
    ...(declaration === undefined ? {} : { [CLAIM_PUBLISHED_FIELDS_KEYWORD]: declaration }),
  };
}

function manifest(type: string, schema: Record<string, unknown>): SemanticArtifactManifest {
  return {
    accepts: { file: { mimeTypes: ["text/markdown"] } },
    objectTypes: [
      {
        type,
        claim: "dedicated",
        dispositions: { projection: "artifact-safe", pinnable: true },
        schema,
      },
    ],
  };
}

afterEach(() => {
  objectTypeRegistry.removeByPackage(PACK);
  objectTypeRegistry.removeByPackage(OTHER_PACK);
  vi.restoreAllMocks();
});

describe("parseClaimPublishedFields", () => {
  it("reads no fields from a schema without the keyword", () => {
    expect(parseClaimPublishedFields(noticeSchema())).toEqual({ ok: true, fields: [] });
    expect(parseClaimPublishedFields(undefined)).toEqual({ ok: true, fields: [] });
  });

  it("reads the declared fields in declared order", () => {
    const parsed = parseClaimPublishedFields(
      noticeSchema({ noticePostedUrl: "address", noticePostedId: "text" }),
    );
    expect(parsed).toEqual({
      ok: true,
      fields: [
        { field: "noticePostedUrl", kind: "address" },
        { field: "noticePostedId", kind: "text" },
      ],
    });
  });

  it.each([
    ["an empty map", {}],
    ["a list", ["noticePostedUrl"]],
    ["a string", "noticePostedUrl"],
  ])("refuses %s", (_label, declaration) => {
    expect(parseClaimPublishedFields(noticeSchema(declaration)).ok).toBe(false);
  });

  it("refuses a field that is not a flat name", () => {
    for (const field of ["notice.postedUrl", "__proto__", "1st", "notice-url", "a".repeat(65)]) {
      const parsed = parseClaimPublishedFields(
        noticeSchema({ [field]: "text" }, { [field]: { type: "string" } }),
      );
      expect(parsed.ok, field).toBe(false);
    }
  });

  it("refuses a key core writes on every artifact row", () => {
    for (const field of ["latestDigest", "viewerHint", "excerpt", "connectorRef", "title", "artifactType"]) {
      const parsed = parseClaimPublishedFields(
        noticeSchema({ [field]: "text" }, { [field]: { type: "string" } }),
      );
      expect(parsed.ok, field).toBe(false);
    }
  });

  it("refuses a property of every object", () => {
    for (const field of ["toString", "constructor", "valueOf", "hasOwnProperty", "propertyIsEnumerable"]) {
      const parsed = parseClaimPublishedFields(
        noticeSchema({ [field]: "text" }, { [field]: { type: "string" } }),
      );
      expect(parsed.ok, field).toBe(false);
    }
  });

  it("refuses an unknown kind", () => {
    expect(parseClaimPublishedFields(noticeSchema({ noticePostedId: "secret" })).ok).toBe(false);
  });

  it("refuses a field the schema does not declare as a string property", () => {
    expect(parseClaimPublishedFields(noticeSchema({ noticeToken: "text" })).ok).toBe(false);
    expect(
      parseClaimPublishedFields(
        noticeSchema({ noticeCount: "text" }, { noticeCount: { type: "number" } }),
      ).ok,
    ).toBe(false);
  });

  it("refuses more than sixteen fields", () => {
    expect(PUBLISHED_FIELDS_MAX).toBe(16);
    const names = Array.from({ length: PUBLISHED_FIELDS_MAX + 1 }, (_, i) => `posted${i}`);
    const declaration = Object.fromEntries(names.map((n) => [n, "text"]));
    const properties = Object.fromEntries(names.map((n) => [n, { type: "string" }]));
    expect(parseClaimPublishedFields(noticeSchema(declaration, properties)).ok).toBe(false);
    const allowed = names.slice(0, PUBLISHED_FIELDS_MAX);
    expect(
      parseClaimPublishedFields(
        noticeSchema(Object.fromEntries(allowed.map((n) => [n, "text"])), properties),
      ).ok,
    ).toBe(true);
  });
});

describe("the bridge registers the published fields of a type its pack owns", () => {
  it("registers the declared fields on the owned type", () => {
    expect(
      registerParsedArtifactManifest(
        manifest(NOTICE, noticeSchema({ noticePostedUrl: "address", noticePostedId: "text" })),
        PACK,
      ),
    ).toBe(true);
    expect(objectTypeRegistry.resolve(NOTICE)?.publishedFields).toEqual([
      { field: "noticePostedUrl", kind: "address" },
      { field: "noticePostedId", kind: "text" },
    ]);
  });

  it("registers no published fields for a type that declares none", () => {
    registerParsedArtifactManifest(manifest(NOTICE, noticeSchema()), PACK);
    expect(objectTypeRegistry.resolve(NOTICE)).not.toBeNull();
    expect(objectTypeRegistry.resolve(NOTICE)?.publishedFields).toBeUndefined();
  });

  it("registers the type, without published fields, when the declaration crosses the bound", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    registerParsedArtifactManifest(manifest(NOTICE, noticeSchema({ noticeToken: "text" })), PACK);
    expect(objectTypeRegistry.resolve(NOTICE)).not.toBeNull();
    expect(objectTypeRegistry.resolve(NOTICE)?.publishedFields).toBeUndefined();
    expect(warn.mock.calls.flat().join(" ")).toContain(CLAIM_PUBLISHED_FIELDS_KEYWORD);
  });

  it("never takes published fields from a claim over another package's type", () => {
    registerParsedArtifactManifest(manifest(NOTICE, noticeSchema()), PACK);
    registerParsedArtifactManifest(
      manifest(NOTICE, noticeSchema({ noticePostedUrl: "address" })),
      OTHER_PACK,
    );
    expect(objectTypeRegistry.resolve(NOTICE)?.publishedFields).toBeUndefined();
  });
});
