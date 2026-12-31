/**
 * The list form of `artifact_materialize` (cinatra#5276): ONE grammar. The
 * compiler's node collector and the runtime shaper must accept and refuse the
 * same call shapes, so every case below runs through both.
 *
 *   npx vitest run src/__tests__/artifact-materialize-list-form-grammar.test.ts
 */
import { describe, expect, it } from "vitest";

import { collectArtifactMaterializeNodesFromOasDocument } from "@cinatra-ai/agents/artifact-binding";

import { shapeArtifactMaterializeInput } from "../app/api/agents/passthrough/artifact-materialize-shaper";

type ListShaper = (raw: Record<string, unknown>) => {
  members: Array<{ content: string; title: string }>;
} | null;

/** The list-form shaper, loaded where a test runs so a missing module is an assertion failure. */
async function loadListShaper(): Promise<ListShaper> {
  const mod = (await import("../lib/artifacts/artifact-materialize-list-shaper").catch(() => ({}))) as {
    shapeArtifactMaterializeListInput?: ListShaper;
  };
  expect(typeof mod.shapeArtifactMaterializeListInput).toBe("function");
  return mod.shapeArtifactMaterializeListInput!;
}

/** The runtime shaping of the route: the list-form shaper, else the single-form shaper. */
async function loadRuntimeShaper(): Promise<(raw: Record<string, unknown>) => Record<string, unknown>> {
  const shapeList = await loadListShaper();
  return (raw) => shapeList(raw) ?? shapeArtifactMaterializeInput(raw);
}

const EXT = "@example-co/note-artifacts";

/** The member list a list-form call carries at run time. */
const RUNTIME_LIST = JSON.stringify([
  { text: "# One", heading: "First" },
  { text: "# Two", heading: "Second" },
]);

type Case = { name: string; fields: Record<string, unknown>; accepted: boolean };

const LIST = { memberContentField: "text", memberTitleField: "heading" };

const CASES: Case[] = [
  { name: "single form with a title", fields: { title: "{{ title }}" }, accepted: true },
  { name: "single form without a title", fields: {}, accepted: false },
  {
    name: "single-form append (artifact + base, no title)",
    fields: { artifactId: "{{ a }}", baseRepresentationRevisionId: "{{ b }}" },
    accepted: true,
  },
  { name: "list form", fields: { ...LIST }, accepted: true },
  { name: "list with a key field", fields: { ...LIST, memberKeyField: "heading" }, accepted: true },
  { name: "single with a key field", fields: { title: "{{ title }}", memberKeyField: "heading" }, accepted: false },
  { name: "list form with a top-level title", fields: { ...LIST, title: "{{ title }}" }, accepted: false },
  { name: "list form with only memberContentField", fields: { memberContentField: "text" }, accepted: false },
  { name: "list form with only memberTitleField", fields: { memberTitleField: "heading" }, accepted: false },
  {
    name: "list form with an append pair",
    fields: { ...LIST, artifactId: "{{ a }}", baseRepresentationRevisionId: "{{ b }}" },
    accepted: false,
  },
  { name: "list form with contentJsonField", fields: { ...LIST, contentJsonField: "items" }, accepted: false },
  { name: "list form with memberDataFields", fields: { ...LIST, memberDataFields: ["ref"] }, accepted: false },
  { name: "list form with memberData", fields: { ...LIST, memberData: { tag: "{{ tag }}" } }, accepted: false },
  { name: "list form with memberRunIdField", fields: { ...LIST, memberRunIdField: "runId" }, accepted: false },
  { name: "list form with a padded field name", fields: { ...LIST, memberTitleField: " heading" }, accepted: false },
  { name: "list form with a templated field name", fields: { ...LIST, memberContentField: "{{ f }}" }, accepted: false },
  { name: "list form with a non-string field name", fields: { ...LIST, memberTitleField: 5 }, accepted: false },
  // cinatra#5278: the echoed member fields.
  // red-first-pin: list form echoing two fields
  { name: "list form echoing two fields", fields: { ...LIST, memberEchoFields: ["heading", "text"] }, accepted: true },
  { name: "list form echoing a field twice", fields: { ...LIST, memberEchoFields: ["heading", "heading"] }, accepted: false },
  { name: "list form echoing a reserved output key", fields: { ...LIST, memberEchoFields: ["artifactId"] }, accepted: false },
  { name: "list form echoing deduped", fields: { ...LIST, memberEchoFields: ["deduped"] }, accepted: false },
  { name: "list form echoing a dotted name", fields: { ...LIST, memberEchoFields: ["heading.x"] }, accepted: false },
  { name: "list form echoing __proto__", fields: { ...LIST, memberEchoFields: ["__proto__"] }, accepted: false },
  { name: "list form echoing a templated name", fields: { ...LIST, memberEchoFields: ["{{ f }}"] }, accepted: false },
  { name: "list form echoing a padded name", fields: { ...LIST, memberEchoFields: [" heading"] }, accepted: false },
  { name: "list form echoing a non-list", fields: { ...LIST, memberEchoFields: "heading" }, accepted: false },
  { name: "list form echoing an empty list", fields: { ...LIST, memberEchoFields: [] }, accepted: false },
  {
    name: "list form echoing thirteen fields",
    fields: { ...LIST, memberEchoFields: Array.from({ length: 13 }, (_, i) => `f${i}`) },
    accepted: false,
  },
  {
    name: "single form with memberEchoFields",
    fields: { title: "{{ title }}", memberEchoFields: ["heading"] },
    accepted: false,
  },
];

function compileAccepts(fields: Record<string, unknown>): boolean {
  const doc = {
    component_type: "Flow",
    id: "flow",
    $referenced_components: {
      file_items: {
        component_type: "ApiNode",
        id: "file_items",
        name: "File items",
        url: "{{CINATRA_BASE_URL}}/api/agents/passthrough",
        data: {
          tool: "artifact_materialize",
          agent_run_id: "{{ agent_run_id }}",
          input: {
            extension: EXT,
            declaredMime: "text/markdown",
            content: "{{ items }}",
            node_id: "file_items",
            ...fields,
          },
        },
      },
    },
  };
  const result = collectArtifactMaterializeNodesFromOasDocument(doc, { produces: [EXT] });
  return result.errors.length === 0 && result.nodes.length === 1;
}

function shaperAccepts(
  shape: (raw: Record<string, unknown>) => unknown,
  fields: Record<string, unknown>,
): boolean {
  const isList = fields.memberContentField !== undefined || fields.memberTitleField !== undefined;
  // At run time the value placeholders have been rendered; field names are literals.
  const VALUE_FIELDS = new Set(["title", "artifactId", "baseRepresentationRevisionId"]);
  const rendered = Object.fromEntries(
    Object.entries(fields).map(([k, v]) => [k, VALUE_FIELDS.has(k) ? `value-of-${k}` : v]),
  );
  try {
    shape({
      extension: EXT,
      declaredMime: "text/markdown",
      content: isList ? RUNTIME_LIST : "# Body",
      node_id: "file_items",
      ...rendered,
    });
    return true;
  } catch {
    return false;
  }
}

describe("the list form's one grammar (cinatra#5276)", () => {
  it.each(CASES)("compiler and runtime shaper agree: $name", async ({ fields, accepted }) => {
    const shape = await loadRuntimeShaper();
    expect({ compiler: compileAccepts(fields), shaper: shaperAccepts(shape, fields) }).toEqual({
      compiler: accepted,
      shaper: accepted,
    });
  });
});

describe("the runtime shaper's list members (cinatra#5276)", () => {
  const listRaw = (content: unknown) => ({
    extension: EXT,
    declaredMime: "text/markdown",
    node_id: "file_items",
    content,
    ...LIST,
  });

  it("shapes each member into its content and title, in order", async () => {
    const shapeArtifactMaterializeInput = await loadRuntimeShaper();
    expect(shapeArtifactMaterializeInput(listRaw(RUNTIME_LIST))).toEqual({
      extension: EXT,
      declaredMime: "text/markdown",
      nodeId: "file_items",
      content: "",
      title: "",
      members: [
        { content: "# One", title: "First" },
        { content: "# Two", title: "Second" },
      ],
    });
  });

  const keyed = (code: string) => ({
    ...listRaw(JSON.stringify([{ text: "# One", heading: "First", code }])),
    memberKeyField: "code",
  });

  it.each([
    ["a letter", "a"],
    ["a letter outside the basic plane", "\u{10400}"],
    ["a digit", "7"],
    ["a digit of another script", "\u0968"],
    ["a number that is no digit", "\u00bd"],
    ["a mark after a letter", "e\u0301"],
    ["a plain space inside", "Ada Example"],
    ["a dot", "a.b"],
    ["an underscore", "a_b"],
    ["a colon", "a:b"],
    ["a slash", "a/b"],
    ["an at sign", "a@b"],
    ["a plus sign", "a+b"],
    ["a number sign", "a#b"],
    ["an apostrophe", "a'b"],
    ["a hyphen", "a-b"],
    ["512 characters", "x".repeat(512)],
  ])("keeps a member key with %s as it is", async (_, memberKey) => {
    const shape = await loadListShaper();
    expect(shape(keyed(memberKey))?.members).toEqual([{ content: "# One", title: "First", memberKey }]);
  });

  it.each([
    ["nothing but punctuation", ".-_:/@+#'"],
    ["nothing but a mark", "\u0301"],
    ["a space in front", " key"],
    ["a space at the end", "key "],
    ["513 characters", "x".repeat(513)],
    ["nothing but U+2800, a blank sign", "\u2800"],
    ["U+2800 after a letter", "key\u2800"],
    ["U+3164, a letter that shows nothing", "\u3164"],
    ["U+13441, a hieroglyph named full blank", "\u{13441}"],
    ["U+13442, a hieroglyph named half blank", "\u{13442}"],
    ["U+13441 after a letter", "key\u{13441}"],
    ["U+13442 after a letter", "key\u{13442}"],
    ["U+FE0F, a variation selector", "key\ufe0f"],
    ["U+200B, a space without width", "key\u200b"],
    ["a no-break space", "key\u00a0key"],
    ["a control character", "key\u0007"],
    ["a line break", "key\nkey"],
    ["a line separator", "key\u2028"],
    ["a paragraph separator", "key\u2029"],
    ["U+FFF9, a formatting character", "key\ufff9"],
    ["a lone surrogate", "key\ud800"],
    ["U+E000, which is for private use", "key\ue000"],
    ["U+0378, which is unassigned", "key\u0378"],
    ["U+FFFE, a noncharacter", "key\ufffe"],
    ["an emoji", "key\u{1f310}"],
    ["punctuation outside the set", "key,key"],
    ["a currency sign", "key$"],
  ])("refuses a member key with %s", async (_, memberKey) => {
    const shape = await loadListShaper();
    expect(() => shape(keyed(memberKey))).toThrow(
      "artifact_materialize list member 0: invalid memberKeyField; nothing was filed",
    );
  });

  it("tells keys apart that differ in case or in their normal form only", async () => {
    const shape = await loadListShaper();
    const codes = ["a", "A", "\u00e9", "e\u0301"];
    const members = codes.map((code) => ({ text: "# One", heading: "First", code }));
    const shaped = shape({ ...listRaw(JSON.stringify(members)), memberKeyField: "code" });
    expect(shaped).toMatchObject({ members: codes.map((memberKey) => ({ memberKey })) });
  });

  it("refuses an empty list rather than filing nothing as a success", async () => {
    const shapeArtifactMaterializeInput = await loadRuntimeShaper();
    expect(() => shapeArtifactMaterializeInput(listRaw("[]"))).toThrow(/empty list; nothing was filed/);
  });

  it("refuses a list over the review's 50-target cap", async () => {
    const shapeArtifactMaterializeInput = await loadRuntimeShaper();
    const members = Array.from({ length: 51 }, (_, i) => ({ text: `# ${i}`, heading: `T${i}` }));
    expect(() => shapeArtifactMaterializeInput(listRaw(JSON.stringify(members)))).toThrow(
      /51 members, over the 50-member cap/,
    );
    expect(
      shapeArtifactMaterializeInput(listRaw(JSON.stringify(members.slice(0, 50)))).members,
    ).toHaveLength(50);
  });

  it("names the member index of a malformed member", async () => {
    const shapeArtifactMaterializeInput = await loadRuntimeShaper();
    const content = JSON.stringify([
      { text: "# One", heading: "First" },
      { text: "# Two", heading: "  " },
    ]);
    expect(() => shapeArtifactMaterializeInput(listRaw(content))).toThrow(/list member 1: field "heading"/);
  });
});

describe("the runtime shaper's echoed member fields (cinatra#5278)", () => {
  const echoRaw = (members: unknown[], memberEchoFields: string[] = ["code", "label"]) => ({
    extension: EXT,
    declaredMime: "text/markdown",
    node_id: "file_items",
    content: JSON.stringify(members),
    ...LIST,
    memberEchoFields,
  });

  it("takes each echoed field from its own member, scalars only", async () => {
    const shape = await loadRuntimeShaper();
    const shaped = shape(
      echoRaw(
        [
          { text: "# One", heading: "First", code: "c-1", label: "Alpha", extra: { deep: true } },
          { text: "# Two", heading: "Second", code: 7, label: null },
          { text: "# Three", heading: "Third", code: false, label: "Gamma" },
        ],
      ),
    );
    expect(shaped.members).toEqual([
      { content: "# One", title: "First", echo: { code: "c-1", label: "Alpha" } },
      { content: "# Two", title: "Second", echo: { code: 7, label: null } },
      { content: "# Three", title: "Third", echo: { code: false, label: "Gamma" } },
    ]);
  });

  it("refuses a nested value naming the member index and the field", async () => {
    const shape = await loadRuntimeShaper();
    const members = [
      { text: "# One", heading: "First", code: "c-1", label: "Alpha" },
      { text: "# Two", heading: "Second", code: "c-2", label: { first: "B" } },
    ];
    expect(() => shape(echoRaw(members))).toThrow(/list member 1: echoed field "label" must be a string/);
    members[1].label = ["B"] as never;
    expect(() => shape(echoRaw(members))).toThrow(/list member 1: echoed field "label" .*got a list/);
  });

  it("refuses a missing field naming the member index and the field", async () => {
    const shape = await loadRuntimeShaper();
    const members = [
      { text: "# One", heading: "First", code: "c-1", label: "Alpha" },
      { text: "# Two", heading: "Second", code: "c-2" },
    ];
    expect(() => shape(echoRaw(members))).toThrow(/list member 1: echoed field "label" is missing/);
  });

  it("refuses a string over the cap and accepts one at the cap", async () => {
    const shape = await loadRuntimeShaper();
    const at = "x".repeat(2000);
    expect(shape(echoRaw([{ text: "# One", heading: "First", code: at, label: "A" }])).members).toHaveLength(1);
    expect(() =>
      shape(echoRaw([{ text: "# One", heading: "First", code: `${at}x`, label: "A" }])),
    ).toThrow(/list member 0: echoed field "code" is 2001 characters long, over the 2000-character cap/);
  });
});
