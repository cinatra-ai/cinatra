import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
// The server-only dependencies a connector declares (cinatra#5318).
//
// A connector names, in `cinatra.serverExternalPackages`, the dependencies the
// host keeps external in its Next server build. The generator collects them,
// and the build configuration appends them to next.config.ts. These cases pin
// both ends on made-up packages, so no shipped package is named.

import { describe, it, expect } from "vitest";

import {
  serverExternalPackagesOf,
  serverExternalPackageEntries,
  emitServerExternalPackages,
  emitModelProviderFacts,
} from "../generate-extension-manifest.mjs";
import {
  renderNextConfig,
  withGeneratedServerExternalPackages,
} from "../../config/generate-build-config.mjs";

const connector = (serverExternalPackages, dependencies = { "example-sdk": "^1.0.0", "@example-org/sdk": "^2.0.0" }) => ({
  name: "@example-org/alpha-connector",
  dependencies,
  cinatra: { kind: "connector", serverExternalPackages },
});

describe("a connector declares its server externals", () => {
  it("reads a list of its own dependencies", () => {
    // red-first-expect: is not a function
    expect(serverExternalPackagesOf(connector(["example-sdk", "@example-org/sdk"]))).toEqual({
      packages: ["example-sdk", "@example-org/sdk"],
      problems: [],
    });
  });

  it("reads nothing when the key is absent, and an empty list as none", () => {
    // red-first-expect: is not a function
    expect(serverExternalPackagesOf({ name: "x", cinatra: { kind: "connector" } })).toEqual({ packages: [], problems: [] });
    expect(serverExternalPackagesOf(connector([]))).toEqual({ packages: [], problems: [] });
  });

  it("refuses a value that is not a list", () => {
    // red-first-expect: is not a function
    for (const value of ["example-sdk", { "example-sdk": true }, null, 1]) {
      const { packages, problems } = serverExternalPackagesOf(connector(value));
      expect(packages).toEqual([]);
      expect(problems).toEqual(["cinatra.serverExternalPackages must be a list of package names"]);
    }
  });

  it("refuses an entry that is not a package name", () => {
    // red-first-expect: is not a function
    for (const bad of ["", "Example-SDK", "./local", "@scope", "@scope/", "a b", 7, null, "../x"]) {
      const { packages, problems } = serverExternalPackagesOf(connector([bad]));
      expect(packages).toEqual([]);
      expect(problems).toHaveLength(1);
      expect(problems[0]).toMatch(/is not a package name/);
    }
  });

  it("refuses a repeated entry and one the connector does not depend on", () => {
    // red-first-expect: is not a function
    expect(serverExternalPackagesOf(connector(["example-sdk", "example-sdk"])).problems).toEqual([
      "cinatra.serverExternalPackages names example-sdk twice",
    ]);
    const notDep = serverExternalPackagesOf(connector(["example-other"]));
    expect(notDep.packages).toEqual([]);
    expect(notDep.problems).toEqual([
      "cinatra.serverExternalPackages names example-other, which is not in this package's dependencies",
    ]);
    // A peer or dev dependency is not a runtime dependency of the connector.
    const peerOnly = { ...connector(["example-peer"]), peerDependencies: { "example-peer": "*" } };
    expect(serverExternalPackagesOf(peerOnly).problems).toHaveLength(1);
  });

  it("refuses the key on a package of another kind", () => {
    // red-first-expect: is not a function
    const agent = { name: "@example-org/alpha-agent", dependencies: { "example-sdk": "1" }, cinatra: { kind: "agent", serverExternalPackages: ["example-sdk"] } };
    expect(serverExternalPackagesOf(agent)).toEqual({
      packages: [],
      problems: ['cinatra.serverExternalPackages is read only on a connector (this package is kind "agent")'],
    });
  });
});

describe("the generator emits the union of the declarations", () => {
  const records = [
    { packageName: "@example-org/zeta-connector", serverExternalPackages: ["example-sdk"] },
    { packageName: "@example-org/alpha-connector", serverExternalPackages: ["example-sdk", "@example-org/sdk"] },
    { packageName: "@example-org/beta-artifact" },
  ];

  it("lists each package once, sorted, with the packages that declare it", () => {
    // red-first-expect: is not a function
    expect(serverExternalPackageEntries(records)).toEqual([
      { package: "@example-org/sdk", declaredBy: ["@example-org/alpha-connector"] },
      { package: "example-sdk", declaredBy: ["@example-org/alpha-connector", "@example-org/zeta-connector"] },
    ]);
  });

  it("writes JSON holding exactly those entries (and an empty list for no declaration)", () => {
    // red-first-expect: is not a function
    expect(JSON.parse(emitServerExternalPackages(records)).nextServerExternalPackages).toEqual(
      serverExternalPackageEntries(records),
    );
    expect(JSON.parse(emitServerExternalPackages([])).nextServerExternalPackages).toEqual([]);
  });
});

describe("the build configuration appends the generated server externals", () => {
  const manifest = {
    tsconfigPaths: [],
    nextServerExternalPackages: [{ comment: "Hand-kept." }, { package: "example-core-lib" }],
    nextTranspilePackages: [],
  };
  const generated = {
    nextServerExternalPackages: [
      { package: "@example-org/sdk", declaredBy: ["@example-org/alpha-connector"] },
      { package: "example-sdk", declaredBy: ["@example-org/alpha-connector"] },
    ],
  };

  it("keeps every hand-kept line and adds the generated packages after them", () => {
    // red-first-expect: is not a function
    const merged = withGeneratedServerExternalPackages(manifest, generated).nextServerExternalPackages;
    expect(merged.slice(0, 2)).toEqual(manifest.nextServerExternalPackages);
    expect(merged.filter((i) => i.package).map((i) => i.package)).toEqual([
      "example-core-lib",
      "@example-org/sdk",
      "example-sdk",
    ]);
    const config = "const nextConfig = {\n  serverExternalPackages: [\n  ],\n  transpilePackages: [\n  ],\n};\n";
    const rendered = renderNextConfig(config, withGeneratedServerExternalPackages(manifest, generated));
    expect(rendered).toContain('    "example-core-lib",\n    // Server-only dependencies');
    expect(rendered).toContain('    "@example-org/sdk",\n    "example-sdk",\n  ],');
    // The declaring package is not written into next.config.ts.
    expect(rendered).not.toContain("alpha-connector");
  });

  it("adds nothing, not even the comment, when no connector declares one", () => {
    // red-first-expect: is not a function
    expect(withGeneratedServerExternalPackages(manifest, { nextServerExternalPackages: [] })).toEqual(manifest);
  });

  it("refuses a package the hand-kept manifest names too", () => {
    // red-first-expect: is not a function
    const handToo = { nextServerExternalPackages: [{ package: "example-core-lib", declaredBy: ["@example-org/alpha-connector"] }] };
    expect(() => withGeneratedServerExternalPackages(manifest, handToo)).toThrow(/remove the hand line/);
  });

  it("refuses a malformed generated file", () => {
    // red-first-expect: is not a function
    expect(() => withGeneratedServerExternalPackages(manifest, {})).toThrow(/nextServerExternalPackages array/);
    expect(() => withGeneratedServerExternalPackages(manifest, { nextServerExternalPackages: [{}] })).toThrow(
      /non-empty package name/,
    );
  });
});

describe("the list of what the pinned model providers name (cinatra#7999)", () => {
  const lay = (root) => {
    const pack = (name, cinatra, manifest, code) => {
      mkdirSync(join(root, name, "src"), { recursive: true });
      writeFileSync(join(root, name, "package.json"), JSON.stringify({ name, files: ["src"], ...manifest, cinatra: { kind: "connector", ...cinatra } }));
      writeFileSync(join(root, name, "src/index.ts"), code);
      return { packageName: name, kind: "connector", sourceDir: name };
    };
    const spark = pack("spark", { llmProvider: {}, serverExternalPackages: ["@spark/sdk"] }, { dependencies: { "@spark/sdk": "1" } }, 'export const A = "https://api.spark.example/v1";\n');
    const other = pack("other", { llmProvider: {}, serverExternalPackages: ["zod"] }, { dependencies: { zod: "1" } }, 'export const B = "https://other.example";\n');
    writeFileSync(join(root, "cinatra-dev-extensions.lock.json"), JSON.stringify({ packages: [{ packageName: "spark" }] }));
    const ember = pack("ember", { llmProvider: {}, serverExternalPackages: ["@ember/sdk"] }, { dependencies: { "@ember/sdk": "1" } }, "export {};\n");
    writeFileSync(join(root, "cinatra-required-extensions.lock.json"), JSON.stringify({ packages: [{ packageName: "ember" }] }));
    return { spark, other, ember };
  };
  const inRoot = (run) => {
    const root = mkdtempSync(join(tmpdir(), "model-facts-"));
    try {
      run(root, lay(root));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };

  it("takes the pinned providers only, by the check's own reading", () => {
    // red-first-expect: is not a function
    inRoot((root, { spark, other, ember }) => {
      const text = emitModelProviderFacts([spark, other, ember], root);
      expect(text).toContain('libraries: Object.freeze(["@ember/sdk","@spark/sdk"])');
      expect(text).toContain('hosts: Object.freeze(["api.spark.example"])');
      expect(text).not.toContain("zod");
      expect(text).not.toContain("other.example");
    });
  });

  it("writes nothing where a pinned package is absent", () => {
    // red-first-expect: is not a function
    inRoot((root, { other }) => {
      expect(emitModelProviderFacts([other], root)).toBeNull();
    });
  });

  it("writes nothing where only some pinned packages are present", () => {
    // red-first-expect: is not a function
    inRoot((root, { spark, other }) => {
      expect(emitModelProviderFacts([spark, other], root)).toBeNull();
    });
  });
});
