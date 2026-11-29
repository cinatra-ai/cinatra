// cinatra#4137 — the core development setup names no connector.
//
// `src/lib/dev-auto-setup.ts` is the VENDOR-NEUTRAL shell that runs every
// connector's own `cinatra.devSetup` hook (cinatra#4113 had put connector code
// into it). This guard reads the shell with the TypeScript parser and decides
// two things structurally, without matching words in free text (cinatra#5060:
// an extension may have any name, so a word scan cannot be the border):
//   - the shell imports no pinned extension package: no static import, re-export,
//     dynamic `import()` or `require()` whose specifier is a package the two
//     committed extension locks pin, or a subpath of one;
//   - the shell names no pinned extension package as a string: no string
//     literal is exactly the package name of a pinned pack.
// The package names come from the locks and are compared as whole strings.
// Comments and other text are not read, so a word that also starts a pack's
// name ("retry twenty times") is not a finding.
//
// The first two cases pass before cinatra#5060 and with it (the shell is
// unchanged); the third case's fixture is new and passes too. Each is declared
// for the red-first check.
// red-first-pin: src/lib/dev-auto-setup.ts imports no pinned extension package
// red-first-pin: src/lib/dev-auto-setup.ts names no pinned extension package as a string
// red-first-pin: the reading finds each structural form and reads no free text

import { readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const REPO = path.resolve(__dirname, "../../..");
const SHELL = "src/lib/dev-auto-setup.ts";
const LOCKS = ["cinatra-required-extensions.lock.json", "cinatra-dev-extensions.lock.json"];

/** Every package the committed locks pin; fails closed on an empty lock. */
function pinnedPackages(): Set<string> {
  const out = new Set<string>();
  for (const lock of LOCKS) {
    const doc = JSON.parse(readFileSync(path.join(REPO, lock), "utf8")) as { packages?: Array<{ packageName?: unknown }> };
    const names = (doc.packages ?? []).map((p) => p.packageName).filter((n): n is string => typeof n === "string");
    if (names.length === 0) throw new Error(`${lock} pins no package`);
    for (const n of names) out.add(n);
  }
  return out;
}

type Findings = { imports: string[]; literals: string[] };

/** The pinned packages a source imports, and the string literals that are exactly a pinned package name. */
function pinnedReferences(source: string, pinned: Set<string>): Findings {
  const sf = ts.createSourceFile("shell.ts", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const imports: string[] = [];
  const literals: string[] = [];
  const specifiers = new Set<ts.Node>();
  const isPinnedSpecifier = (spec: string) =>
    [...pinned].some((pkg) => spec === pkg || spec.startsWith(`${pkg}/`));

  const visit = (node: ts.Node) => {
    let spec: ts.Expression | undefined;
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
      spec = node.moduleSpecifier;
    } else if (ts.isCallExpression(node) && node.arguments.length > 0) {
      const callee = node.expression;
      if (callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === "require")) {
        spec = node.arguments[0];
      }
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      spec = node.moduleReference.expression;
    }
    if (spec && ts.isStringLiteralLike(spec)) {
      specifiers.add(spec);
      if (isPinnedSpecifier(spec.text)) imports.push(spec.text);
    }
    if (ts.isStringLiteralLike(node) && !specifiers.has(node) && pinned.has(node.text)) literals.push(node.text);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { imports, literals };
}

describe("the core development setup names no connector (cinatra#4137)", () => {
  const pinned = pinnedPackages();
  const shell = readFileSync(path.join(REPO, SHELL), "utf8");

  it("src/lib/dev-auto-setup.ts imports no pinned extension package", () => {
    expect(pinnedReferences(shell, pinned).imports).toEqual([]);
  });

  it("src/lib/dev-auto-setup.ts names no pinned extension package as a string", () => {
    expect(pinnedReferences(shell, pinned).literals).toEqual([]);
  });

  it("the reading finds each structural form and reads no free text", () => {
    const pkg = [...pinned].sort()[0];
    const leaf = pkg.replace(/^@[^/]+\//, "");
    const word = leaf.split("-")[0];

    const caught = pinnedReferences(
      [
        `import { a } from "${pkg}";`,
        `export { b } from "${pkg}/server";`,
        `const c = await import("${pkg}");`,
        `const d = require("${pkg}/dev-setup");`,
        `const e = "${pkg}";`,
        "const f = `" + pkg + "`;",
      ].join("\n"),
      pinned,
    );
    expect(caught.imports).toEqual([pkg, `${pkg}/server`, pkg, `${pkg}/dev-setup`]);
    expect(caught.literals).toEqual([pkg, pkg]);

    const free = pinnedReferences(
      [
        `// retry ${word} times; the ${pkg} hook runs on its own`,
        `console.log("could not hand the ${word} connection over to ${leaf}");`,
        `const g = "${pkg}-fork";`,
        `import { h } from "@/lib/${word}-helpers";`,
      ].join("\n"),
      pinned,
    );
    expect(free).toEqual({ imports: [], literals: [] });
  });
});
