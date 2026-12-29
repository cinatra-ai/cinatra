/**
 * THE TEXT PROJECTION READS THE JSON CONTENT TYPES AN INSTALLED ARTIFACT TYPE
 * DECLARES (follow-up recorded on cinatra#6285 and cinatra#6254).
 *
 * The content channel projected a `file` revision as text only for a fixed set
 * of mimes, so a JSON document form an installed artifact extension declares in
 * its `cinatra.artifact.accepts.file.mimeTypes` (a structured `+json` suffix
 * type) reached its display as `unsupported-form`. The rule is generic: a mime
 * an installed artifact type declares is projected as text when it is a JSON
 * document form (`application/json` or `application/<x>+json`). Core names no
 * extension; the fixture package below is a test fixture, not a real pack.
 */
import { afterEach, describe, expect, it } from "vitest";

import { objectTypeRegistry } from "@cinatra-ai/objects/registry";
import {
  buildArtifactContentProjection,
  isJsonDocumentMime,
  readDeclaredJsonTextMimes,
  resolveArtifactContentClass,
} from "@/lib/artifacts/artifact-content-channel";
import { GENERATED_ARTIFACT_RENDERERS } from "@/lib/generated/artifact-renderers";

const FIXTURE_PACKAGE = "@fixture/declared-json-artifact";
const FIXTURE_TYPE = `${FIXTURE_PACKAGE}:artifact`;
const DECLARED_JSON = "application/vnd.fixture.record+json";
const DECLARED_NOT_JSON = "application/vnd.fixture.archive";

function registerFixture(mimeTypes: string[]): void {
  objectTypeRegistry.register(
    {
      type: FIXTURE_TYPE,
      label: "Fixture record",
      category: "content",
      isArtifact: { accepts: { file: { mimeTypes } } },
    } as unknown as Parameters<typeof objectTypeRegistry.register>[0],
    FIXTURE_PACKAGE,
  );
}

afterEach(() => {
  objectTypeRegistry.removeByPackage(FIXTURE_PACKAGE);
});

describe("JSON document mimes", () => {
  it("recognises application/json and the application +json structured suffix", () => {
    expect(isJsonDocumentMime("application/json")).toBe(true);
    expect(isJsonDocumentMime("application/vnd.fixture.record+json")).toBe(true);
    expect(isJsonDocumentMime("Application/Vnd.Fixture.Record+JSON; charset=utf-8")).toBe(true);
  });

  it("refuses everything else: other suffixes, wildcards, other top-level types", () => {
    expect(isJsonDocumentMime("image/svg+xml")).toBe(false);
    expect(isJsonDocumentMime("application/vnd.fixture.archive")).toBe(false);
    expect(isJsonDocumentMime("application/*")).toBe(false);
    expect(isJsonDocumentMime("*/*")).toBe(false);
    expect(isJsonDocumentMime("application/+json")).toBe(false);
    expect(isJsonDocumentMime("text/vnd.fixture+json")).toBe(false);
    expect(isJsonDocumentMime("application/jsonp")).toBe(false);
  });
});

describe("declared JSON mimes of installed artifact types", () => {
  it("projects a declared +json mime as text once its artifact type is installed", () => {
    expect(resolveArtifactContentClass({ form: "file", mime: DECLARED_JSON })).toBeNull();
    registerFixture([DECLARED_JSON, DECLARED_NOT_JSON]);
    expect(readDeclaredJsonTextMimes().has(DECLARED_JSON)).toBe(true);
    expect(resolveArtifactContentClass({ form: "file", mime: DECLARED_JSON })).toBe("text");
    expect(
      resolveArtifactContentClass({ form: "file", mime: `${DECLARED_JSON}; charset=utf-8` }),
    ).toBe("text");
  });

  it("does not project a declared mime that is not a JSON document form", () => {
    registerFixture([DECLARED_JSON, DECLARED_NOT_JSON]);
    expect(readDeclaredJsonTextMimes().has(DECLARED_NOT_JSON)).toBe(false);
    expect(resolveArtifactContentClass({ form: "file", mime: DECLARED_NOT_JSON })).toBeNull();
  });

  it("does not project a +json mime that no installed artifact type declares", () => {
    registerFixture([DECLARED_JSON]);
    expect(
      resolveArtifactContentClass({ form: "file", mime: "application/vnd.fixture.other+json" }),
    ).toBeNull();
  });

  it("knows no package's own JSON form while no type that declares it is registered", () => {
    const packageForms = [
      ...new Set(Object.values(GENERATED_ARTIFACT_RENDERERS).flatMap((entry) => entry.representations)),
    ].filter((mime) => isJsonDocumentMime(mime) && mime !== "application/json");
    expect(packageForms.length).toBeGreaterThan(0);
    const known = packageForms.filter(
      (mime) => resolveArtifactContentClass({ form: "file", mime }) !== null,
    );
    expect(known).toEqual([]);
  });

  it("stops projecting the mime when its artifact type is removed", () => {
    registerFixture([DECLARED_JSON]);
    expect(resolveArtifactContentClass({ form: "file", mime: DECLARED_JSON })).toBe("text");
    objectTypeRegistry.removeByPackage(FIXTURE_PACKAGE);
    expect(resolveArtifactContentClass({ form: "file", mime: DECLARED_JSON })).toBeNull();
  });

  it("builds a text projection for a stored item of the declared type", async () => {
    registerFixture([DECLARED_JSON]);
    const projection = await buildArtifactContentProjection(
      {
        orgId: "org-1",
        artifactId: "art-1",
        representationRevisionId: "rev-1",
        form: "file",
        mime: DECLARED_JSON,
      },
      { readPinnedSubstance: () => ({ class: "text", text: '{"name":"x"}' }) },
    );
    expect(projection).toMatchObject({ kind: "text", text: '{"name":"x"}' });
  });

  it("still gives a binary or markup file no content class", () => {
    registerFixture([DECLARED_JSON]);
    expect(resolveArtifactContentClass({ form: "file", mime: "image/svg+xml" })).toBeNull();
    expect(resolveArtifactContentClass({ form: "file", mime: "application/pdf" })).toBeNull();
  });
});
