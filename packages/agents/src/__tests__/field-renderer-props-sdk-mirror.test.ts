// The host mirror of the public field-renderer props contract (cinatra#1625,
// epic #1620 S8 — M3). @cinatra-ai/agents RE-EXPORTS the props types + the ABI
// version from @cinatra-ai/sdk-ui (the single source of truth), so the ~34
// in-core importers keep resolving from @cinatra-ai/agents unchanged. This pins:
//   1. the version is a SINGLE authority (agents value === sdk-ui value === 1);
//   2. the re-exported types are type-identical to the sdk-ui leaf;
//   3. the registry passes on these three types of the leaf and no other name of it.

import { describe, it, expect, expectTypeOf } from "vitest";
import { readFile } from "node:fs/promises";
import ts from "typescript";
import { FIELD_RENDERER_PROPS_API_VERSION as VERSION_FROM_SDK } from "@cinatra-ai/sdk-ui/field-renderer-props";
import type {
  FieldRendererProps as SdkProps,
  FieldRendererContext as SdkContext,
  RendererMode as SdkMode,
} from "@cinatra-ai/sdk-ui/field-renderer-props";
// The host mirror surface (field-renderer-components re-exports the version;
// field-renderer-registry re-exports the types).
import { FIELD_RENDERER_PROPS_API_VERSION as VERSION_FROM_AGENTS } from "../field-renderer-components";
import type {
  FieldRendererProps as AgentsProps,
  FieldRendererContext as AgentsContext,
  RendererMode as AgentsMode,
} from "../field-renderer-registry";

const LEAF = "@cinatra-ai/sdk-ui/field-renderer-props";

/**
 * What a module passes on from the SDK leaf, read from its syntax tree: each
 * export declaration that names the leaf and, for a name imported from it,
 * `export { a }`, `export default a` and the plain alias `export type b = a`
 * (also written `ns.a` or `import(...).a`). `*` stands for the whole leaf. The
 * leaf is matched by its package path. Another statement that only uses a leaf
 * type, such as a new type built from it, is not a re-export and is not read.
 */
function passedOnFromLeaf(source: string): string[] {
  const file = ts.createSourceFile("module.ts", source, ts.ScriptTarget.Latest, true);
  const isLeaf = (node: ts.Node | undefined) => node !== undefined && ts.isStringLiteralLike(node) && node.text === LEAF;
  // local name -> name in the leaf, for everything imported from it
  const imported = new Map<string, string>();
  for (const statement of file.statements) {
    if (!ts.isImportDeclaration(statement) || !isLeaf(statement.moduleSpecifier)) continue;
    const { name, namedBindings } = statement.importClause ?? {};
    if (name) imported.set(name.text, "default");
    if (namedBindings && ts.isNamespaceImport(namedBindings)) imported.set(namedBindings.name.text, "*");
    if (namedBindings && ts.isNamedImports(namedBindings)) {
      for (const e of namedBindings.elements) imported.set(e.name.text, (e.propertyName ?? e.name).text);
    }
  }
  const passedOn: string[] = [];
  const add = (from: string, as: string) => passedOn.push(from === as ? from : `${from} as ${as}`);
  const addImported = (local: string, as: string) => {
    const from = imported.get(local);
    if (from !== undefined) add(from, as);
  };
  for (const statement of file.statements) {
    if (ts.isExportDeclaration(statement)) {
      const { moduleSpecifier, exportClause } = statement;
      if (moduleSpecifier) {
        if (!isLeaf(moduleSpecifier)) continue;
        if (!exportClause) passedOn.push("*");
        else if (ts.isNamespaceExport(exportClause)) add("*", exportClause.name.text);
        else for (const e of exportClause.elements) add((e.propertyName ?? e.name).text, e.name.text);
      } else if (exportClause && ts.isNamedExports(exportClause)) {
        for (const e of exportClause.elements) addImported((e.propertyName ?? e.name).text, e.name.text);
      }
    } else if (ts.isExportAssignment(statement) && ts.isIdentifier(statement.expression)) {
      addImported(statement.expression.text, "default");
    } else if (ts.isTypeAliasDeclaration(statement) && statement.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) {
      const { type } = statement;
      if (ts.isTypeReferenceNode(type) && ts.isIdentifier(type.typeName)) {
        addImported(type.typeName.text, statement.name.text);
      } else if (ts.isTypeReferenceNode(type) && ts.isQualifiedName(type.typeName) && ts.isIdentifier(type.typeName.left)) {
        if (imported.get(type.typeName.left.text) === "*") add(type.typeName.right.text, statement.name.text);
      } else if (ts.isImportTypeNode(type) && ts.isLiteralTypeNode(type.argument) && isLeaf(type.argument.literal)) {
        add(type.qualifier && ts.isIdentifier(type.qualifier) ? type.qualifier.text : "*", statement.name.text);
      }
    }
  }
  return passedOn.sort();
}

describe("field-renderer props — host mirror of @cinatra-ai/sdk-ui", () => {
  it("has a single version authority: agents re-export === sdk-ui leaf === 1", () => {
    expect(VERSION_FROM_AGENTS).toBe(1);
    expect(VERSION_FROM_AGENTS).toBe(VERSION_FROM_SDK);
  });

  it("re-exports type-identical props/context/mode from the SDK leaf", () => {
    expectTypeOf<AgentsProps>().toEqualTypeOf<SdkProps>();
    expectTypeOf<AgentsContext>().toEqualTypeOf<SdkContext>();
    expectTypeOf<AgentsMode>().toEqualTypeOf<SdkMode>();
  });

  it("re-exports the three props types of the SDK leaf and no other", async () => {
    const source = await readFile(new URL("../field-renderer-registry.ts", import.meta.url), "utf8");
    expect(passedOnFromLeaf(source)).toEqual(["FieldRendererContext", "FieldRendererProps", "RendererMode"]);
  });

  // The reading above, on made-up source.
  it.each([
    ["a star", `export * from "${LEAF}";`, ["*"]],
    ["a type star", `export type * from "${LEAF}";`, ["*"]],
    ["a star under a name", `export * as props from "${LEAF}";`, ["* as props"]],
    ["a type star under a name", `export type * as props from "${LEAF}";`, ["* as props"]],
    ["a list of types", `export type { FieldRendererProps, Extra } from "${LEAF}";`, ["Extra", "FieldRendererProps"]],
    ["a second declaration", `export type { A } from "${LEAF}";\nexport type { B } from '${LEAF}';`, ["A", "B"]],
    ["a new name", `export { RendererMode as Mode } from "${LEAF}";`, ["RendererMode as Mode"]],
    ["a type inside a list", `export { type Extra } from "${LEAF}";`, ["Extra"]],
    ["an import, then an export", `import type { Extra } from "${LEAF}";\nexport type { Extra };`, ["Extra"]],
    ["renamed twice", `import { Extra as Local } from "${LEAF}";\nexport { Local as Other };`, ["Extra as Other"]],
    ["the whole leaf imported, then exported", `import * as props from "${LEAF}";\nexport { props };`, ["* as props"]],
    ["a default export of an import", `import type { Extra } from "${LEAF}";\nexport default Extra;`, ["Extra as default"]],
    ["a plain alias of an import", `import type { Extra } from "${LEAF}";\nexport type Other = Extra;`, ["Extra as Other"]],
    ["a plain alias through the whole leaf", `import type * as props from "${LEAF}";\nexport type Other = props.Extra;`, ["Extra as Other"]],
    ["a plain alias of an import type", `export type Other = import("${LEAF}").Extra;`, ["Extra as Other"]],
    ["an import kept for own use", `import type { Extra } from "${LEAF}";\nexport type Holder = { value: Extra };`, []],
    ["another module", `export * from "./other";\nimport type { Extra } from "./other";\nexport type { Extra };`, []],
  ])("reads %s", (_form, source, passedOn) => {
    expect(passedOnFromLeaf(source)).toEqual(passedOn);
  });
});
