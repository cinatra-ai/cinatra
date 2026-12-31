import { execFileSync } from "node:child_process";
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
  const SPARK = "@example-org/spark-connector";
  const EMBER = "@example-org/ember-connector";
  const inRoot = (run) => {
    const root = mkdtempSync(join(tmpdir(), "model-facts-"));
    const dirOf = (name) => join(root, "extensions", name.slice(1));
    const git = (name, ...args) => execFileSync("git", ["-C", dirOf(name), "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    // A provider on disk that names one library and one host, not committed.
    const lay = (name, library, host) => {
      mkdirSync(join(dirOf(name), "src"), { recursive: true });
      writeFileSync(join(dirOf(name), "package.json"), JSON.stringify({ name, files: ["src"], dependencies: { [library]: "1" }, cinatra: { kind: "connector", llmProvider: {}, serverExternalPackages: [library] } }));
      writeFileSync(join(dirOf(name), "src/index.ts"), `export const A = "https://${host}/v1";\n`);
    };
    const commit = (name) => {
      git(name, "init", "-q");
      git(name, "add", "-A");
      git(name, "commit", "-qm", "a revision");
      return git(name, "rev-parse", "HEAD");
    };
    const pin = (dev, required) => {
      const lock = (pins) => JSON.stringify({ packages: Object.entries(pins).map(([packageName, resolvedSha]) => ({ packageName, resolvedSha })) });
      writeFileSync(join(root, "package.json"), JSON.stringify({ cinatra: { devExtensions: {} } }));
      writeFileSync(join(root, "cinatra-dev-extensions.lock.json"), lock(dev));
      writeFileSync(join(root, "cinatra-required-extensions.lock.json"), lock(required));
    };
    try {
      lay(SPARK, "@spark/sdk", "api.spark.example");
      lay(EMBER, "@ember/sdk", "api.ember.example");
      run({ root, dirOf, git, lay, commit, pin, emit: () => emitModelProviderFacts(root) });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };

  it("takes the providers of both locks and no other package on disk", () => {
    // red-first-expect: is not a function
    inRoot(({ lay, commit, pin, emit }) => {
      lay("@example-org/other-connector", "zod", "other.example");
      pin({ [SPARK]: commit(SPARK) }, { [EMBER]: commit(EMBER) });
      const text = emit();
      expect(text).toContain('libraries: Object.freeze(["@ember/sdk","@spark/sdk"])');
      expect(text).toContain('hosts: Object.freeze(["api.ember.example","api.spark.example"])');
    });
  });

  it("reads the pinned commit, also when the checkout stands at an older one with edits and new files", () => {
    // red-first-expect: is not a function
    inRoot(({ dirOf, git, lay, commit, pin, emit }) => {
      const older = commit(SPARK);
      lay(SPARK, "@spark/new-sdk", "new.spark.example");
      const pinned = commit(SPARK);
      git(SPARK, "checkout", "-q", older);
      lay(SPARK, "@edited/sdk", "edited.example");
      writeFileSync(join(dirOf(SPARK), "src/more.ts"), 'export const B = "https://untracked.example";\n');
      pin({ [SPARK]: pinned }, {});
      const text = emit();
      // A deleted manifest changes nothing: it is read from the commit too.
      rmSync(join(dirOf(SPARK), "package.json"));
      expect(emit()).toBe(text);
      expect(text).toContain('libraries: Object.freeze(["@spark/new-sdk"])');
      expect(text).toContain('hosts: Object.freeze(["new.spark.example"])');
    });
  });

  it("makes no list when a checkout is one revision behind, and names the provider and both revisions", () => {
    // red-first-expect: to throw error including
    inRoot(({ commit, pin, emit }) => {
      const older = commit(SPARK);
      const pinned = "b".repeat(40);
      pin({ [SPARK]: pinned }, { [EMBER]: commit(EMBER) });
      expect(emit).toThrow(`does not contain the pinned commit ${pinned} of ${SPARK}; the checkout is at ${older}`);
    });
  });

  it("makes no list when a pinned package is absent or is no git checkout", () => {
    // red-first-expect: to throw error including
    inRoot(({ dirOf, commit, pin, emit }) => {
      pin({ [SPARK]: commit(SPARK) }, { [EMBER]: "b".repeat(40) });
      expect(emit).toThrow("is not a git checkout of its own");
      rmSync(dirOf(EMBER), { recursive: true, force: true });
      expect(emit).toThrow(`the pinned pack ${EMBER} is not checked out`);
    });
  });
});
