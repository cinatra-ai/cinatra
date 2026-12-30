// cinatra#7012: the rules on a connector's source live in the check package. These cases state their
// findings in full, once from the gate and else from the rules themselves.
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { readSharedRules } from "../../ci/extension-suite-gate.mjs";
import { stripComments } from "../../audit/lib/strip-comments.mjs";
import { runConformanceGate } from "../conformance-gate.mjs";
import { OBJECTS_INTEGRATION_ROAD } from "../../../packages/extensions/check/src/conformance-rules.mjs";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
// Loaded inside the tests, so that this file also loads in a tree where the rules have not moved.
const RULES_FILE = "packages/extensions/check/src/connector-border.mjs";
const moved = () => {
  expect(existsSync(join(repoRoot, RULES_FILE)), `${RULES_FILE} is there`).toBe(true);
  return import("../../../packages/extensions/check/src/connector-border.mjs");
};

// The gate's recorded lists shrink, so its case has one of its own.
vi.mock("../lib/conformance-rules.mjs", async (original) => ({ ...(await original()), CONNECTOR_ARTIFACT_BORDER_FLOOR: {}, CONNECTOR_OBJECT_WRITE_FLOOR: { "@example-org/plum:src/gone.ts": 1 } }));

// These cases pass before the move too:
// red-first-pin: the suite gate reads the names of the moved rules in the checkout
// red-first-pin: the gate gives the findings of the three rules
it("the suite gate reads the names of the moved rules in the checkout", () => {
  const { names, reason } = readSharedRules({ repoRoot, sha: "HEAD" });
  for (const rule of ["border.connector-creates-artifact", "border.connector-writes-object", "border.connector-floor-stale"]) expect(names, reason).toContain(rule);
});

describe("what a connector's source does with artifacts and objects", () => {
  const pkg = { name: "@example-org/plum", cinatra: { kind: "connector" } };
  const ROAD = "@example-org/host:seed";
  const NONE = { roads: {}, objectWrites: {} };
  const over = async (files, floors = NONE, of = pkg) => {
    const { connectorArtifactBorder } = await moved();
    const readText = (rel) => {
      if (files[rel] === null) throw new Error("not there");
      return files[rel];
    };
    return connectorArtifactBorder(of, Object.keys(files), readText, stripComments, { artifactCreatingRoads: [ROAD, "createSeed"] }, floors);
  };
  const names = (file, road, line) => ({
    rule: "border.connector-creates-artifact", file,
    detail: `names the road "${road}" (first at line ${line}), by which the application creates an artifact — a connector gives an agent its connection and its tools and never makes the application create an artifact on its behalf.`,
  });
  const writes = (file, line) => ({
    rule: "border.connector-writes-object", file,
    detail: `writes an object through "${OBJECTS_INTEGRATION_ROAD}" (saveObject at line ${line}) — a connector gives an agent its connection and its tools; the agent's own step stores what it produced. Registering an object type or a sync adapter there is no write.`,
  });
  const episode = (file, line) => ({
    rule: "border.connector-writes-object", file,
    detail: `writes a text into the knowledge graph through "${OBJECTS_INTEGRATION_ROAD}" (addGraphitiEpisodeForObject at line ${line}) — a connector gives an agent its connection and its tools; the agent's own step stores what it produced.`,
  });

  it("each road is one finding per file; a comment, a longer name and a file that cannot be read are none", async () => {
    const files = { "src/a.ts": `x;\nuse("${ROAD}"); use("${ROAD}"); createSeed();`, "src/b.ts": `// ${ROAD}\ncreateSeeds(); recreateSeed(); use("${ROAD}-more");`, "src/c.ts": null, "src/d.ts": "createSeed();" };
    expect(await over(files)).toEqual({ findings: [names("src/a.ts", ROAD, 2), names("src/a.ts", "createSeed", 2), names("src/d.ts", "createSeed", 1)], floored: [], stale: [] });
  });

  it("a recorded road is on the floor, and a recorded one that is gone is stale; other packages are not read", async () => {
    const used = `@example-org/plum:src/a.ts:${ROAD}`;
    const gone = `@example-org/plum:src/b.ts:${ROAD}`;
    const roads = { [used]: "plum#1", [gone]: "plum#2", [`@example-org/plum-more:src/a.ts:${ROAD}`]: "plum#3" };
    expect(await over({ "src/a.ts": `use("${ROAD}"); createSeed();` }, { ...NONE, roads })).toEqual({
      findings: [names("src/a.ts", "createSeed", 1)],
      floored: [{ ...names("src/a.ts", ROAD, 1), floorKey: used, detail: `${names("src/a.ts", ROAD, 1).detail} Floored: plum#1.` }],
      stale: [{
        rule: "border.connector-floor-stale", file: "src/b.ts", floorKey: gone,
        detail: `the floor entry "${gone}" matches no finding — remove it from CONNECTOR_ARTIFACT_BORDER_FLOOR (the floor only shrinks).`,
      }],
    });
  });

  const PROVIDER = `const objects = resolve("${OBJECTS_INTEGRATION_ROAD}");`;
  it("writes above the recorded number fail, a text into the knowledge graph always does, and a number too high is stale", async () => {
    const files = { "src/a.ts": `${PROVIDER}\nobjects.saveObject(1);\nobjects.saveObject(2);\nobjects.addGraphitiEpisodeForObject(3);`, "src/b.ts": "other.saveObject(1);" };
    const [a, b, c] = ["src/a.ts", "src/b.ts", "src/c.ts"].map((file) => `@example-org/plum:${file}`);
    const result = await over(files, { ...NONE, objectWrites: { [a]: 1, [b]: 1, [c]: 2, "@example-org/pear:src/a.ts": 5 } });
    expect(result).toEqual({
      findings: [writes("src/a.ts", 3), episode("src/a.ts", 4)],
      floored: [writes("src/a.ts", 2), writes("src/b.ts", 1)].map((f, i) => ({ ...f, floorKey: [a, b][i], detail: `${f.detail} Recorded in CONNECTOR_OBJECT_WRITE_FLOOR.` })),
      stale: [{
        rule: "border.connector-floor-stale", file: "src/c.ts", floorKey: c,
        detail: `CONNECTOR_OBJECT_WRITE_FLOOR records 2 object write(s) for "${c}" and the file has 0 — lower or remove the entry (the list only shrinks).`,
      }],
    });
  });

  it("the gate gives the findings of the three rules", () => {
    const dir = mkdtempSync(join(tmpdir(), "moved-border-rules-"));
    try {
      const files = {
        "package.json": JSON.stringify({ ...pkg, version: "0.0.1", files: ["src"] }),
        "src/a.ts": 'x;\nuse("@cinatra-ai/host:email-routing");\n',
        "src/b.ts": `${PROVIDER}\nobjects.saveObject({ typeHint: "@example-org/plum:pear" });\n`,
      };
      mkdirSync(join(dir, "src"));
      for (const [rel, text] of Object.entries(files)) writeFileSync(join(dir, rel), text);
      const { blocking, borderNotes } = runConformanceGate({ packageDir: dir, sdkRoot: repoRoot, baseline: {} });
      expect(blocking.filter((f) => f.rule.startsWith("border."))).toEqual([names("src/a.ts", "@cinatra-ai/host:email-routing", 2), writes("src/b.ts", 2)]);
      const floorKey = "@example-org/plum:src/gone.ts";
      expect(borderNotes).toEqual([{
        rule: "border.connector-floor-stale", file: "src/gone.ts", floorKey,
        detail: `no use here; the application's floor drops the entry "${floorKey}" at its next pin of this connector (the floor only shrinks).`,
      }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("without the provider in the package a write of that name is none", async () => {
    expect(await over({ "src/a.ts": "other.saveObject(1); other.addGraphitiEpisodeForObject(2);" })).toEqual({ findings: [], floored: [], stale: [] });
  });

  it("a package of another kind is not judged", async () => {
    const floors = { roads: { [`@example-org/plum:src/a.ts:${ROAD}`]: "plum#1" }, objectWrites: { "@example-org/plum:src/a.ts": 1 } };
    expect(await over({ "src/a.ts": `${PROVIDER} createSeed(); objects.saveObject(1);` }, floors, { ...pkg, cinatra: { kind: "agent" } })).toEqual({ findings: [], floored: [], stale: [] });
  });
});
