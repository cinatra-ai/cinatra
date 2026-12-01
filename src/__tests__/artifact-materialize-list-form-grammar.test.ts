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

function shaperAccepts(fields: Record<string, unknown>): boolean {
  const isList = fields.memberContentField !== undefined || fields.memberTitleField !== undefined;
  // At run time the value placeholders have been rendered; field names are literals.
  const VALUE_FIELDS = new Set(["title", "artifactId", "baseRepresentationRevisionId"]);
  const rendered = Object.fromEntries(
    Object.entries(fields).map(([k, v]) => [k, VALUE_FIELDS.has(k) ? `value-of-${k}` : v]),
  );
  try {
    shapeArtifactMaterializeInput({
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
  it.each(CASES)("compiler and runtime shaper agree: $name", ({ fields, accepted }) => {
    expect({ compiler: compileAccepts(fields), shaper: shaperAccepts(fields) }).toEqual({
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

  it("shapes each member into its content and title, in order", () => {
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

  it("refuses an empty list rather than filing nothing as a success", () => {
    expect(() => shapeArtifactMaterializeInput(listRaw("[]"))).toThrow(/empty list; nothing was filed/);
  });

  it("refuses a list over the review's 50-target cap", () => {
    const members = Array.from({ length: 51 }, (_, i) => ({ text: `# ${i}`, heading: `T${i}` }));
    expect(() => shapeArtifactMaterializeInput(listRaw(JSON.stringify(members)))).toThrow(
      /51 members, over the 50-member cap/,
    );
    expect(
      shapeArtifactMaterializeInput(listRaw(JSON.stringify(members.slice(0, 50)))).members,
    ).toHaveLength(50);
  });

  it("names the member index of a malformed member", () => {
    const content = JSON.stringify([
      { text: "# One", heading: "First" },
      { text: "# Two", heading: "  " },
    ]);
    expect(() => shapeArtifactMaterializeInput(listRaw(content))).toThrow(/list member 1: field "heading"/);
  });
});
