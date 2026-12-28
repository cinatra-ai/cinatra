import { describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";

import {
  CURRENT_ALLOWLIST,
  scan,
} from "../marketplace-mcp-client-banned.mjs";

function makeRepo() {
  const root = mkdtempSync(join(tmpdir(), "mmc-ban-"));
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "packages/marketplace-mcp-client/src"), { recursive: true });
  mkdirSync(join(root, "packages/some-other-pkg/src"), { recursive: true });
  return root;
}

describe("CURRENT_ALLOWLIST", () => {
  it("is frozen", () => {
    expect(() => {
      // @ts-expect-error - runtime mutation guard
      CURRENT_ALLOWLIST.push("foo");
    }).toThrow();
  });

  it("contains the known import sites that ship before the swap", () => {
    // These are the call sites whose imports MUST be migrated to the
    // published contract package. The list shrinks as the swap PR
    // migrates each one.
    expect([...CURRENT_ALLOWLIST]).toContain("src/app/configuration/environment/marketplace-publish-actions.ts");
  });

  // red-first-expect: to deeply equal []
  it("lists no file of the job that keeps the newest versions: it calls no function of the marketplace", () => {
    // The package of the job, and the file (with its test) that gives it this instance's registry and store.
    const ofTheJob = (file) => file.startsWith("packages/marketplace-sync/") || file.includes("extension-newest-versions-deps");
    expect(CURRENT_ALLOWLIST.filter(ofTheJob)).toEqual([]);
  });
});

describe("scan() — passes when only allowlisted files reference the banned name", () => {
  it("returns ok=true when there are no banned imports anywhere", () => {
    const root = makeRepo();
    try {
      writeFileSync(join(root, "src/clean.ts"), "export const x = 1;\n");
      const result = scan(root);
      expect(result.ok).toBe(true);
      expect(result.unallowlistedHits).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("returns ok=true when only the allowlisted vendored package itself references the name", () => {
    const root = makeRepo();
    try {
      writeFileSync(
        join(root, "packages/marketplace-mcp-client/src/index.ts"),
        'export * from "./client.js";\n',
      );
      writeFileSync(
        join(root, "packages/marketplace-mcp-client/src/client.ts"),
        '// @cinatra-ai/marketplace-mcp-client exports go here\n',
      );
      const result = scan(root);
      expect(result.ok).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("scan() — rejects new unallowlisted imports of the banned name", () => {
  it("rejects a new file importing the vendored package", () => {
    const root = makeRepo();
    try {
      writeFileSync(
        join(root, "src/new-consumer.ts"),
        'import { createHttpMarketplaceMcpClient } from "@cinatra-ai/marketplace-mcp-client";\n',
      );
      const result = scan(root);
      expect(result.ok).toBe(false);
      expect(result.unallowlistedHits).toHaveLength(1);
      expect(result.unallowlistedHits[0].path).toBe("src/new-consumer.ts");
      expect(result.unallowlistedHits[0].hits.length).toBeGreaterThan(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects a non-allowlisted file with a deep path into packages/marketplace-mcp-client/", () => {
    // Test the `packages/marketplace-mcp-client/...` regex by writing a
    // YAML / config / doc that literally names the path (a realistic
    // regression — e.g. a workflow file naming the vendored path that
    // wasn't allowlisted, or a doc snippet someone wrote that references
    // the path directly without the npm scope prefix).
    const root = makeRepo();
    try {
      writeFileSync(
        join(root, "packages/some-other-pkg/src/regression.yaml"),
        '# This file mentions packages/marketplace-mcp-client/src/client.ts as a regression case\n',
      );
      const result = scan(root);
      expect(result.ok).toBe(false);
      expect(result.unallowlistedHits.some(h => h.path.includes("regression.yaml"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects an unallowlisted import inside scripts/ (regression: prior SKIP_DIRS bug pruned the whole scripts tree)", () => {
    const root = makeRepo();
    try {
      mkdirSync(join(root, "scripts"), { recursive: true });
      writeFileSync(
        join(root, "scripts/new-helper.mjs"),
        'import { Foo } from "@cinatra-ai/marketplace-mcp-client";\n',
      );
      const result = scan(root);
      expect(result.ok).toBe(false);
      expect(result.unallowlistedHits.some(h => h.path === "scripts/new-helper.mjs")).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("ignores node_modules", () => {
    const root = makeRepo();
    try {
      mkdirSync(join(root, "node_modules/some-dep"), { recursive: true });
      writeFileSync(
        join(root, "node_modules/some-dep/index.js"),
        '// references @cinatra-ai/marketplace-mcp-client deep inside node_modules\n',
      );
      const result = scan(root);
      expect(result.ok).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not trip on the audit script's own self-reference", () => {
    // The real script + its real test file are excluded from scanning by
    // the SELF_REFERENCING_FILES allowlist inside the scanner. Build a
    // fixture repo that mirrors the real script's path layout + ensure
    // those files are skipped, while an unallowlisted scripts/ file IS
    // caught.
    const root = makeRepo();
    try {
      mkdirSync(join(root, "scripts/audit/__tests__"), { recursive: true });
      mkdirSync(join(root, ".github/workflows"), { recursive: true });
      writeFileSync(
        join(root, "scripts/audit/marketplace-mcp-client-banned.mjs"),
        '// Real audit script references @cinatra-ai/marketplace-mcp-client by design\n',
      );
      writeFileSync(
        join(root, "scripts/audit/__tests__/marketplace-mcp-client-banned.test.mjs"),
        '// Test file references @cinatra-ai/marketplace-mcp-client in fixtures\n',
      );
      writeFileSync(
        join(root, ".github/workflows/marketplace-mcp-client-banned.yml"),
        '# Workflow doc names @cinatra-ai/marketplace-mcp-client\n',
      );
      const result = scan(root);
      const selfHits = result.unallowlistedHits.filter(h =>
        h.path === "scripts/audit/marketplace-mcp-client-banned.mjs" ||
        h.path === "scripts/audit/__tests__/marketplace-mcp-client-banned.test.mjs" ||
        h.path === ".github/workflows/marketplace-mcp-client-banned.yml",
      );
      expect(selfHits).toEqual([]);
      expect(result.ok).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

/** Hits of one file, written alone into a fixture repo. */
function hitsFor(path, content) {
  const root = makeRepo();
  try {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
    return scan(root).unallowlistedHits.flatMap((entry) => entry.hits);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const EXAMPLE = "packages/example/src/index.ts";

describe("scan() — a relative reference is judged by what it resolves to", () => {
  it.each([
    ["sibling package, into the client", EXAMPLE, 'import { a } from "../../marketplace-mcp-client/src/http-client";\n'],
    ["sibling package, one level up", "packages/example/index.ts", 'import { a } from "../marketplace-mcp-client/src/http-client";\n'],
    ["sibling package, the directory itself", EXAMPLE, "import { a } from '../../marketplace-mcp-client';\n"],
    ["sibling package, trailing slash", EXAMPLE, 'import { a } from "../../marketplace-mcp-client/";\n'],
    ["side-effect import", EXAMPLE, 'import "../../marketplace-mcp-client/src/index";\n'],
    ["import over several lines", EXAMPLE, 'import {\n  a,\n} from\n  "../../marketplace-mcp-client/src/index";\n'],
    ["export-from", EXAMPLE, 'export * from "../../marketplace-mcp-client/src/index";\n'],
    ["type import", EXAMPLE, 'type A = import("../../marketplace-mcp-client/src/types").A;\n'],
    ["dynamic import", EXAMPLE, 'await import("../../marketplace-mcp-client/src/index");\n'],
    ["dynamic import of a template literal", EXAMPLE, "await import(`../../marketplace-mcp-client`);\n"],
    ["require", "packages/example/src/index.cjs", "require('../../marketplace-mcp-client/src/index');\n"],
    ["module mock", "packages/example/src/a.test.tsx", 'vi.mock("../../marketplace-mcp-client/src/http-client");\n'],
    ["a detour", EXAMPLE, 'import { a } from "../../other/../marketplace-mcp-client/src/index";\n'],
    ["file: dependency under another name", "packages/example/package.json", '{ "dependencies": { "client": "file:../marketplace-mcp-client" } }\n'],
    ["tsconfig reference", "packages/example/tsconfig.json", '{ "references": [{ "path": "../marketplace-mcp-client" }] }\n'],
  ])("rejects: %s", (_name, path, content) => {
    expect(hitsFor(path, content)).toHaveLength(1);
  });

  it("reports the line of the reference", () => {
    expect(hitsFor(EXAMPLE, 'const x = 1;\nimport "../../marketplace-mcp-client/src/index";\n')).toEqual([
      'L2: "../../marketplace-mcp-client/src/index"',
    ]);
  });

  it.each([
    ["a distinct directory with the same prefix", EXAMPLE, 'import "../../marketplace-mcp-client-tools/src/index";\n'],
    ["the same words that resolve elsewhere", EXAMPLE, 'import "./marketplace-mcp-client/src/index";\n'],
    ["another sibling", EXAMPLE, 'import "../../marketplace-sync/src/index";\n'],
    ["the client's own files importing each other", "packages/marketplace-mcp-client/tests/client.test.ts", 'import "../src/client";\nimport "..";\n'],
  ])("passes: %s", (_name, path, content) => {
    expect(hitsFor(path, content)).toEqual([]);
  });
});

describe("scan() — the vendored directory named without a trailing path", () => {
  it.each([
    ["double quotes", 'import { a } from "../../packages/marketplace-mcp-client";\n'],
    ["single quotes", "import { a } from '../../packages/marketplace-mcp-client';\n"],
    ["template literal", "await import(`../../packages/marketplace-mcp-client`);\n"],
    ["trailing slash", 'import { a } from "../../packages/marketplace-mcp-client/";\n'],
    ["through an alias of the root", 'import { a } from "@/../packages/marketplace-mcp-client";\n'],
  ])("rejects: %s", (_name, content) => {
    expect(hitsFor("src/lib/consumer.ts", content)).not.toEqual([]);
  });

  it("rejects a tsconfig path to the directory", () => {
    expect(
      hitsFor("tsconfig.test.json", '{ "paths": { "client": ["packages/marketplace-mcp-client"] } }\n'),
    ).toHaveLength(1);
  });

  it.each([
    ["a distinct directory with the same prefix", "src/a.ts", 'import "../packages/marketplace-mcp-client-tools/src/index";\n'],
    ["the quoted distinct directory", "src/a.ts", 'import "../packages/marketplace-mcp-client-tools";\n'],
    ["prose", "docs/a.md", "The client is in `packages/marketplace-mcp-client` today.\n"],
    ["a CI step that runs the package's own suite", ".github/workflows/a.yml", "run: cd packages/marketplace-mcp-client && pnpm test\n"],
    ["a quoted directory in a workflow", ".github/workflows/a.yml", 'working-directory: "packages/marketplace-mcp-client"\n'],
  ])("passes: %s", (_name, path, content) => {
    expect(hitsFor(path, content)).toEqual([]);
  });
});

describe("scan() — the package name is matched whole", () => {
  it.each([
    ["the package", EXAMPLE, 'import "@cinatra-ai/marketplace-mcp-client";\n'],
    ["a subpath", EXAMPLE, 'import "@cinatra-ai/marketplace-mcp-client/http-client";\n'],
    ["a dependency", "packages/example/package.json", '{ "dependencies": { "@cinatra-ai/marketplace-mcp-client": "workspace:*" } }\n'],
    ["a version", "docs/a.md", "pnpm add @cinatra-ai/marketplace-mcp-client@1.0.0\n"],
    ["the end of a line", "docs/a.md", "pnpm add @cinatra-ai/marketplace-mcp-client\n"],
    ["the end of the file", "docs/a.md", "pnpm add @cinatra-ai/marketplace-mcp-client"],
    ["the end of a sentence (no name ends with a dot)", "docs/a.md", "Import it from @cinatra-ai/marketplace-mcp-client.\n"],
    ["emphasis (no name ends with an underscore)", "docs/a.md", "Import _@cinatra-ai/marketplace-mcp-client_ here.\n"],
  ])("rejects: %s", (_name, path, content) => {
    expect(hitsFor(path, content)).toHaveLength(1);
  });

  it.each([
    ["an import", EXAMPLE, 'import "@cinatra-ai/marketplace-mcp-client-tools";\n'],
    ["an import of a subpath", EXAMPLE, 'import "@cinatra-ai/marketplace-mcp-client-tools/x";\n'],
    ["a dependency", "packages/example/package.json", '{ "dependencies": { "@cinatra-ai/marketplace-mcp-client-tools": "1.0.0" } }\n'],
    ["a trailing hyphen", "packages/example/package.json", '{ "dependencies": { "@cinatra-ai/marketplace-mcp-client-": "1.0.0" } }\n'],
    ["a dot inside the name", EXAMPLE, 'import "@cinatra-ai/marketplace-mcp-client.js";\n'],
    ["an underscore inside the name", EXAMPLE, 'import "@cinatra-ai/marketplace-mcp-client_v2";\n'],
  ])("passes a distinct package that starts with the name: %s", (_name, path, content) => {
    expect(hitsFor(path, content)).toEqual([]);
  });
});
