// The resolution road of the generated artifact renderer map (cinatra#5318).
//
// The generator emits one tsconfig path alias per renderer specifier it
// imports, and the build configuration merges those aliases into tsconfig.json.
// These cases pin both ends on made-up packs, so no shipped pack is named.

import { describe, it, expect } from "vitest";

import {
  artifactRendererAliasEntries,
  emitArtifactRendererAliases,
} from "../generate-extension-manifest.mjs";
import {
  renderTsconfig,
  withGeneratedTsconfigPaths,
} from "../../config/generate-build-config.mjs";

const entry = (packageName, slot, file) => ({
  packageName,
  slot,
  specifier: `${packageName}/src/renderers/${file}`,
  representations: [],
  propsApiVersion: 1,
  resolution: "guardedOptional",
  aliasTarget: `./extensions/example-org/${packageName.split("/")[1]}/src/renderers/${file}.tsx`,
});

const RENDERERS = [
  entry("@example-org/zeta-artifact", "detail", "detail"),
  entry("@example-org/alpha-artifact", "listRow", "list-row"),
  entry("@example-org/alpha-artifact", "detail", "detail"),
];

describe("the generator emits one alias per renderer specifier", () => {
  it("maps each specifier to its entry file, sorted by alias", () => {
    // red-first-expect: is not a function
    expect(artifactRendererAliasEntries(RENDERERS)).toEqual([
      {
        alias: "@example-org/alpha-artifact/src/renderers/detail",
        target: "./extensions/example-org/alpha-artifact/src/renderers/detail.tsx",
      },
      {
        alias: "@example-org/alpha-artifact/src/renderers/list-row",
        target: "./extensions/example-org/alpha-artifact/src/renderers/list-row.tsx",
      },
      {
        alias: "@example-org/zeta-artifact/src/renderers/detail",
        target: "./extensions/example-org/zeta-artifact/src/renderers/detail.tsx",
      },
    ]);
  });

  it("refuses one specifier that two entries would map to different files", () => {
    const clash = { ...RENDERERS[0], slot: "preview", aliasTarget: "./extensions/example-org/zeta-artifact/other.tsx" };
    expect(() => artifactRendererAliasEntries([RENDERERS[0], clash])).toThrow(/would alias two files/);
  });

  it("writes JSON whose tsconfigPaths are exactly those entries (and an empty list for no renderer)", () => {
    // red-first-expect: is not a function
    const written = JSON.parse(emitArtifactRendererAliases(RENDERERS));
    expect(written.tsconfigPaths).toEqual(artifactRendererAliasEntries(RENDERERS));
    expect(JSON.parse(emitArtifactRendererAliases([])).tsconfigPaths).toEqual([]);
  });
});

describe("the build configuration merges the generated aliases into tsconfig.json", () => {
  const manifest = {
    tsconfigPaths: [{ alias: "@example-org/core", target: "./packages/core/src/index.ts" }],
    nextServerExternalPackages: [],
    nextTranspilePackages: [],
  };
  const generatedPaths = () => ({ tsconfigPaths: artifactRendererAliasEntries(RENDERERS) });

  it("renders the hand-kept and the generated aliases in one paths object", () => {
    // red-first-expect: is not a function
    const tsconfig = '{\n  "compilerOptions": {\n    "paths": {\n    }\n  }\n}\n';
    const rendered = renderTsconfig(tsconfig, withGeneratedTsconfigPaths(manifest, generatedPaths()));
    // The last hand-kept entry keeps its place and its (absent) trailing comma.
    expect(rendered).toContain(
      '"@example-org/zeta-artifact/src/renderers/detail": ["./extensions/example-org/zeta-artifact/src/renderers/detail.tsx"],\n',
    );
    expect(rendered).toContain('"@example-org/core": ["./packages/core/src/index.ts"]\n');
  });

  it("moves and changes no hand-kept line: generated aliases go in beside the packs they belong to", () => {
    // red-first-expect: is not a function
    const hand = (alias) => ({ alias, target: `./${alias.replace("@example-org/", "")}.tsx` });
    const handKept = [
      hand("@example-org/first"),
      hand("@example-org/alpha-artifact/src/renderers/detail"),
      hand("@example-org/gamma-artifact/src/renderers/detail"),
      hand("@example-org/last"),
    ];
    const generated = {
      tsconfigPaths: [
        { alias: "@example-org/alpha-artifact/src/renderers/detail", target: "./alpha-artifact/src/renderers/detail.tsx" },
        { alias: "@example-org/beta-artifact/src/renderers/detail", target: "./beta-artifact/src/renderers/detail.tsx" },
        { alias: "@example-org/zeta-artifact/src/renderers/detail", target: "./zeta-artifact/src/renderers/detail.tsx" },
        { alias: "@example-org/aaa-artifact/src/renderers/detail", target: "./aaa-artifact/src/renderers/detail.tsx" },
      ],
    };
    const merged = withGeneratedTsconfigPaths({ ...manifest, tsconfigPaths: handKept }, generated).tsconfigPaths;
    const aliases = merged.map((e) => e.alias);
    expect(aliases).toEqual([
      "@example-org/first",
      "@example-org/aaa-artifact/src/renderers/detail",
      "@example-org/alpha-artifact/src/renderers/detail",
      "@example-org/beta-artifact/src/renderers/detail",
      "@example-org/zeta-artifact/src/renderers/detail",
      "@example-org/gamma-artifact/src/renderers/detail",
      "@example-org/last",
    ]);
    // Every hand-kept entry is the same object content, in the same relative order.
    expect(merged.filter((e) => handKept.includes(e))).toEqual(handKept);
  });

  it("writes the generated aliases before the last hand-kept entry when no pack of the manifest is among them", () => {
    // red-first-expect: is not a function
    const aliases = withGeneratedTsconfigPaths(manifest, generatedPaths()).tsconfigPaths.map((e) => e.alias);
    expect(aliases.at(-1)).toBe("@example-org/core");
    expect(aliases).toHaveLength(4);
  });

  it("keeps an alias written both by hand and by the generator once, and refuses it with another target", () => {
    // red-first-expect: is not a function
    const generated = generatedPaths();
    const handWritten = {
      ...manifest,
      tsconfigPaths: [...manifest.tsconfigPaths, generated.tsconfigPaths[0]],
    };
    const merged = withGeneratedTsconfigPaths(handWritten, generated).tsconfigPaths.map((e) => e.alias);
    expect(merged).toEqual([
      "@example-org/core",
      "@example-org/alpha-artifact/src/renderers/detail",
      "@example-org/alpha-artifact/src/renderers/list-row",
      "@example-org/zeta-artifact/src/renderers/detail",
    ]);
    const otherTarget = {
      ...manifest,
      tsconfigPaths: [...manifest.tsconfigPaths, { ...generated.tsconfigPaths[0], target: "./elsewhere.tsx" }],
    };
    expect(() => withGeneratedTsconfigPaths(otherTarget, generated)).toThrow(/differs from the hand-written target/);
  });
});
