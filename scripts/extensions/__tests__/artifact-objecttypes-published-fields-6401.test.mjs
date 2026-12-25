// The published fields a type declares (cinatra#6401), as the generator, the
// conformance check and the install road judge them: the keyword
// `x-cinatra-published` in the inline schema of a claim. The plain-script
// restatement must give the same verdict as the canonical TS parse
// (packages/objects/src/claims.ts `parseClaimPublishedFields`).

import { describe, it, expect } from "vitest";

import { validateArtifactObjectTypeClaims } from "../artifact-objecttypes-claims.mjs";
import {
  CLAIM_PUBLISHED_FIELDS_KEYWORD,
  CORE_ARTIFACT_DATA_KEYS,
  publishedFieldsDeclarationProblems,
} from "../lib/conformance-rules.mjs";
import {
  CLAIM_PUBLISHED_FIELDS_KEYWORD as TS_KEYWORD,
  CORE_ARTIFACT_DATA_KEYS as TS_CORE_ARTIFACT_DATA_KEYS,
  parseClaimPublishedFields,
} from "../../../packages/objects/src/claims.ts";

const PACK = "@fixture-scope/notice-artifact";
const NOTICE = `${PACK}:notice`;

const schema = (declaration, extraProperties = {}) => ({
  type: "object",
  properties: {
    noticePostedUrl: { type: "string" },
    noticePostedId: { type: "string" },
    ...extraProperties,
  },
  additionalProperties: true,
  ...(declaration === undefined ? {} : { [CLAIM_PUBLISHED_FIELDS_KEYWORD]: declaration }),
});

function listOf(properties) {
  return { type: "array", items: { type: "object", properties } };
}

function records(keys, property = listOf({ board: { type: "string" }, link: { type: "string" } })) {
  return schema({ postings: keys }, { postings: property });
}

const cin = (type, s) => ({
  kind: "artifact",
  artifact: { objectTypes: [{ type, claim: "dedicated", schema: s }] },
});

const CASES = [
  ["no declaration", schema(undefined), true],
  ["two declared fields", schema({ noticePostedUrl: "address", noticePostedId: "text" }), true],
  ["an empty map", schema({}), false],
  ["a list", schema(["noticePostedUrl"]), false],
  ["a path", schema({ "notice.postedUrl": "text" }, { "notice.postedUrl": { type: "string" } }), false],
  ["an unknown kind", schema({ noticePostedId: "secret" }), false],
  ["a field that is no property", schema({ noticeToken: "text" }), false],
  ["a property that is no string", schema({ noticeCount: "text" }, { noticeCount: { type: "number" } }), false],
  [
    "seventeen fields",
    schema(
      Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`posted${i}`, "text"])),
      Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`posted${i}`, { type: "string" }])),
    ),
    false,
  ],
  // A key core writes on every artifact row is never a published field.
  ...["latestDigest", "viewerHint", "excerpt", "connectorRef", "title", "mime"].map((field) => [
    `the core key ${field}`,
    schema({ [field]: "text" }, { [field]: { type: "string" } }),
    false,
  ]),
  // A property of every object is never a published field.
  ...["toString", "constructor", "valueOf", "hasOwnProperty", "isPrototypeOf"].map((field) => [
    `the object property ${field}`,
    schema({ [field]: "text" }, { [field]: { type: "string" } }),
    false,
  ]),
  // The blog post type's three fields stay allowed.
  [
    "the blog post type's declaration",
    schema(
      { wordpressPublishedUrl: "address", wordpressPublishedExternalId: "text", wordpressPublishedRevisionId: "text" },
      {
        wordpressPublishedUrl: { type: "string" },
        wordpressPublishedExternalId: { type: "string" },
        wordpressPublishedRevisionId: { type: "string" },
      },
    ),
    true,
  ],
  // A list of records (cinatra#7136): a map of record keys to kinds, over an
  // array property whose items state each key as a string.
  ["a list of records", records({ board: "text", link: "address" }), true],
  ["a record key core writes on a row", records({ title: "text" }, listOf({ title: { type: "string" } })), true],
  ["a list of records with no key", records({}), false],
  ["a record key of an unknown kind", records({ board: "secret" }), false],
  ["a record key that is a path", records({ "a.b": "text" }, listOf({ "a.b": { type: "string" } })), false],
  ["a record key of every object", records({ toString: "text" }, listOf({ toString: { type: "string" } })), false],
  ["a record key the items lack", records({ token: "text" }), false],
  ["a record key that is no string", records({ count: "text" }, listOf({ count: { type: "number" } })), false],
  ["a list property that is no array", records({ board: "text" }, { type: "string" }), false],
  ["items that are no object", records({ board: "text" }, { type: "array", items: { type: "string" } }), false],
  [
    "seventeen record keys",
    records(
      Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`key${i}`, "text"])),
      listOf(Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`key${i}`, { type: "string" }]))),
    ),
    false,
  ],
  ["a list under a core key", schema({ title: { board: "text" } }, { title: listOf({ board: { type: "string" } }) }), false],
];

describe("the published fields declaration (cinatra#6401)", () => {
  it("names the same keyword and the same core keys as the canonical parse", () => {
    expect(CLAIM_PUBLISHED_FIELDS_KEYWORD).toBe(TS_KEYWORD);
    expect([...CORE_ARTIFACT_DATA_KEYS]).toEqual([...TS_CORE_ARTIFACT_DATA_KEYS]);
  });

  it.each(CASES)("%s: the check and the canonical parse agree", (_label, s, valid) => {
    expect(publishedFieldsDeclarationProblems(s).length === 0).toBe(valid);
    expect(parseClaimPublishedFields(s).ok).toBe(valid);
    const errors = validateArtifactObjectTypeClaims(PACK, cin(NOTICE, s));
    expect(errors.length === 0).toBe(valid);
  });

  it("refuses a declaration on a claim over another package's type", () => {
    const errors = validateArtifactObjectTypeClaims(
      "@fixture-scope/other-artifact",
      cin(NOTICE, schema({ noticePostedUrl: "address" })),
    );
    expect(errors.join("\n")).toContain("may only be declared on a type this package owns");
  });
});
