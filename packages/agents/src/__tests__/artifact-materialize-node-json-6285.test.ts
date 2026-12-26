import { describe, it, expect } from "vitest";

import {
  ARTIFACT_BINDING_AUTHORABLE_MIMES,
  ARTIFACT_MATERIALIZE_TOOL,
  collectArtifactMaterializeNodesFromOasDocument,
  isArtifactMaterializeAuthorableMime,
} from "../artifact-binding";

// An `artifact_materialize` node may declare an `application/<x>+json` type
// (cinatra#6285). The grammar knows no installed type: the write admits such a
// mime only when the resolved artifact type declares it and the content parses
// as JSON. EndNode bindings keep the closed set.

const EXT = "@fixture-scope/fixture-template-artifact";

function doc(declaredMime: string): Record<string, unknown> {
  return {
    component_type: "Flow",
    id: "flow",
    $referenced_components: {
      persist_template: {
        component_type: "ApiNode",
        id: "persist_template",
        name: "Persist template",
        url: "{{CINATRA_BASE_URL}}/api/agents/passthrough",
        data: {
          tool: ARTIFACT_MATERIALIZE_TOOL,
          agent_run_id: "{{ cinatra_run_id }}",
          input: {
            extension: EXT,
            content: "{{ template }}",
            title: "{{ title }}",
            declaredMime,
            node_id: "persist_template",
          },
        },
      },
    },
  };
}

describe("artifact_materialize node: application/<x>+json (cinatra#6285)", () => {
  it("collects a node that declares an application/<x>+json type", () => {
    const mime = "application/vnd.fixture.template+json";
    const result = collectArtifactMaterializeNodesFromOasDocument(doc(mime), { produces: [EXT] });
    expect(result.errors).toEqual([]);
    expect(result.nodes).toEqual([{ nodeId: "persist_template", extension: EXT, declaredMime: mime }]);
  });

  for (const mime of [
    "application/vnd.fixture.template+xml",
    "application/*+json",
    "application/+json",
    "application/vnd.fixture.template+json; charset=utf-8",
    "text/vnd.fixture+json",
  ]) {
    it(`still refuses ${mime}`, () => {
      const result = collectArtifactMaterializeNodesFromOasDocument(doc(mime), { produces: [EXT] });
      expect(result.nodes).toEqual([]);
      expect(result.errors[0]).toContain("not text-authorable");
    });
  }

  it("leaves the closed set as it is", () => {
    for (const mime of ARTIFACT_BINDING_AUTHORABLE_MIMES) {
      expect(isArtifactMaterializeAuthorableMime(mime)).toBe(true);
    }
    expect([...ARTIFACT_BINDING_AUTHORABLE_MIMES].some((m) => m.endsWith("+json"))).toBe(false);
  });
});
