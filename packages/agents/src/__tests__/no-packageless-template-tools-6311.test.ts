// cinatra#6311: no MCP tool writes an `agent_templates` row outside the
// package, review and install road. The old `agent_compile` / `agent_save`
// tools (a text turned into a template row with no package) and
// `agent_template_duplicate` (a copy of a row with no package) are removed:
// they are neither in the handler maps the MCP server registers, nor in the
// tool metadata, nor in the authz inventory.
//
// The property is then proven by behaviour. Each tool the list test finds is
// run with a package-less write and must refuse it with nothing written; the
// same tool with a named package must reach the row write (so the refusal is
// the product's, not the harness's).
//
// What the list test reads:
// 1. Files: the `.ts` and `.tsx` modules of `packages/agents/src`, without test
//    files and `.d.ts` files.
// 2. Start: each entry of the three tool maps the agents registry registers,
//    with what the map's function states beside the returned object.
// 3. Followed: functions, variables and classes declared at the top of a
//    module, through static imports (named, renamed, default, whole-module),
//    `import()` and `require()` of a written path, names another module passes
//    on, the package's own `@cinatra-ai/agents` names, and functions, objects
//    and classes handed on as values.
// 4. A tool is listed for any of: a call or hand-on of `createAgentTemplate`,
//    `createLocalAgentTemplateVersion`, `upsertExternalAgentTemplate`,
//    `upsertBuiltInAssistantAgentTemplate`, `importAgent*` or
//    `ensureAgentPackage*`; a query-builder `insert()` of the agent table; an
//    `INSERT INTO` of it in a string or template literal, each one of a
//    statement read; `import()` or `require()` of a computed path.
// 5. The agent table is read as `agentTemplates` (also as a property, a renamed
//    import or a name taken from a module object), as "agent_templates" written
//    in a string, as a name declared as either in the code, the module or the
//    module it comes from, and as a call that is given it or gives it back.
// 6. Names check: every exported function of these files that inserts in one of
//    the forms of 4 and 5, a private helper counted as the exported functions of
//    its module that use it, carries one of the names of 4.
//
// Next stage, not read: a function put in place at run time (a registry or a
// setter), beyond the code that names it; a table handed in as a parameter; a
// statement put together from several strings; modules outside
// `packages/agents/src` (a write behind one counts only by its name); the run
// tool the registry adds for each published agent, and tools registered outside
// the agents package. Not followed by design: the registry install road
// `installAgentFromPackage`, which takes a published package name as a required
// input and reads the row from that package.
//
// The package names below are made up and occur nowhere in core.

import { describe, it, expect, vi, beforeEach } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join, posix, resolve } from "node:path";
import ts from "typescript";
import { createZipBuffer } from "../zip-helpers";

const PKG = "@quillbrook-labs/tally-sketch-agent";

vi.mock("server-only", () => ({}));
// The registry's other registrations (a run tool per published agent, the
// discovery surfaces) read the database; the tool maps are what is checked.
vi.mock("../mcp/agent-tools-registry", () => ({ registerPublishedAgentTools: vi.fn(async () => {}) }));
vi.mock("../mcp/discovery", () => ({ registerAgentBuilderDiscovery: vi.fn() }));
vi.mock("next/navigation", () => ({
  redirect: () => {
    throw new Error("redirect() must not be reached with { redirect: false }");
  },
}));

const { createTemplate, updateTemplate, createVersion, readTemplateByName } = vi.hoisted(() => ({
  createTemplate: vi.fn(async (..._a: unknown[]) => {}),
  updateTemplate: vi.fn(async (..._a: unknown[]) => {}),
  createVersion: vi.fn(async (..._a: unknown[]) => {}),
  readTemplateByName: vi.fn(async (..._a: unknown[]) => null as { id: string } | null),
}));

vi.mock("../store", () => ({
  readAgentTemplateById: vi.fn(),
  deleteAgentTemplate: vi.fn(),
  readAgentRuns: vi.fn(),
  readAgentRunsByTemplate: vi.fn(),
  readAgentRunById: vi.fn(),
  readAgentTemplates: vi.fn(),
  readAgentTemplateByPackageName: (...a: unknown[]) => readTemplateByName(...a),
  updateAgentTemplate: async (...a: unknown[]) =>
    (await updateTemplate(...a)) ?? { id: (a as [string])[0] },
  createAgentTemplate: (...a: unknown[]) => createTemplate(...a),
  createAgentVersion: (...a: unknown[]) => createVersion(...a),
  updateAgentTemplateOrigin: vi.fn(async () => {}),
  setAgentTemplatePackageName: vi.fn(),
  readAgentRunMessages: vi.fn(),
  readRunCoOwners: vi.fn().mockResolvedValue([]),
  updateAgentRun: vi.fn(),
  createAgentRun: vi.fn(),
  deleteAgentRun: vi.fn(),
  readAgentTemplatesByOrg: vi.fn(),
}));

vi.mock("../agent-template-identity", async () => {
  const { identityClaimMockFrom } = await import("./helpers/identity-claim-mock");
  return identityClaimMockFrom((n: string) => readTemplateByName(n) as never);
});

vi.mock("../auth-policy", () => ({
  enforceRunAccess: vi.fn(),
  actorContextFromMcpRequest: vi.fn(),
}));

vi.mock("@/lib/authz", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/authz")>();
  return {
    ...original,
    can: vi.fn(),
    logAuditEvent: vi.fn(),
  };
});

vi.mock("@/lib/auth-session", () => ({
  getAuthSession: vi.fn().mockResolvedValue(null),
  isPlatformAdmin: vi.fn().mockReturnValue(false),
  requireAdminSession: vi.fn().mockResolvedValue({
    user: { id: "u-admin" },
    session: { activeOrganizationId: "org-1" },
  }),
}));

vi.mock("@/lib/better-auth-db", () => ({
  readTeamsForUser: vi.fn().mockResolvedValue([]),
  readProjectsForUser: vi.fn().mockResolvedValue([]),
}));

// The import road's collaborators outside the row write. No package here has an
// install record.
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  readInstalledExtensionsByPackageName: vi.fn(async () => []),
}));
vi.mock("@cinatra-ai/extensions/destination-resolver", () => ({
  resolvePublishDestination: async () => ({ registryUrl: "https://registry.test" }),
}));
vi.mock("@/lib/instance-identity-store", () => ({ readInstanceIdentity: () => null }));
vi.mock("@cinatra-ai/extensions/license-detection", () => ({
  detectSpdxLicense: async () => ({ tier: "permissive", spdxId: "Apache-2.0" }),
  LicenseDetectionRejectedError: class extends Error {},
  LicenseAcknowledgementRequiredError: class extends Error {},
}));
vi.mock("@cinatra-ai/extensions/permissions-actions", () => ({
  setExtensionInstaller: vi.fn(async () => ({ ok: true })),
  saveExtensionAccessPolicy: vi.fn(async () => ({ ok: true })),
  addExtensionCoOwner: vi.fn(async () => ({ ok: true })),
}));
vi.mock("../materialize-agent-package", () => ({
  withGlobalExtensionLifecycleLock: (fn: () => unknown) => fn(),
}));
vi.mock("../publish-template", () => ({ publishAgentTemplateAndBindVersion: vi.fn() }));

// The real compiler returns a package identity only from a readable sibling
// manifest; the stand-in reads the staged package.json the same way.
async function stagedManifestName(oasSourcePath?: string): Promise<string | null> {
  if (!oasSourcePath) return null;
  const { readFile } = await import("node:fs/promises");
  const { dirname, join: joinPath } = await import("node:path");
  for (const candidate of [
    joinPath(dirname(oasSourcePath), "..", "package.json"),
    joinPath(dirname(oasSourcePath), "package.json"),
  ]) {
    try {
      const parsed = JSON.parse(await readFile(candidate, "utf8")) as { name?: unknown };
      return typeof parsed.name === "string" ? parsed.name : null;
    } catch {
      // try the next candidate, as the real sibling read does
    }
  }
  return null;
}
vi.mock("../oas-compiler", () => ({
  isCompiledPublishRows: () => false,
  compileOasAgentJson: async (opts: { oasSourcePath?: string }) => ({
    ok: true,
    value: {
      approvalPolicy: { steps: [] },
      inputSchema: { type: "object", properties: {} },
      outputSchema: null,
      prompt: null,
      packageName: await stagedManifestName(opts.oasSourcePath),
      packageVersion: "0.2.0",
      agentDependencies: {},
      type: "leaf",
      compiledPlan: [],
      hitlScreens: [],
      llmConfig: null,
      toolboxes: [],
      agentSpecVersion: "26.1.0",
      triggerMode: "full",
      gatedSteps: [],
      cinatraConfig: null,
    },
  }),
}));

// Stub the other heavy deps that get pulled in via the handler module.
vi.mock("@/lib/background-jobs", () => ({ enqueueBackgroundJob: vi.fn(), BACKGROUND_JOB_NAMES: {} }));
vi.mock("@/lib/mcp-pagination", () => ({ decodeCursor: vi.fn(() => 0), buildListPage: vi.fn((items: unknown) => items) }));
vi.mock("../trigger-service", () => ({ resolveTriggerConfig: vi.fn(), updateTriggerConfig: vi.fn(), deleteTriggerConfig: vi.fn(), triggerAgentManually: vi.fn() }));
vi.mock("../compiler", () => ({ compileWorkflow: vi.fn() }));
vi.mock("../wayflow-url", () => ({
  resolveWayflowUrl: vi.fn(),
  WAYFLOW_UNDICI_TIMEOUT_MS: 60_000,
  AGENT_RUN_TIMEOUT_MAX_SECONDS: 86_400,
}));
vi.mock("../validate-agent-json", () => ({ validateOasAgentJson: vi.fn() }));
vi.mock("../verdaccio/client", () => ({ deleteAgentPackageVersion: vi.fn(), deprecateAgentPackageVersion: vi.fn(), publishAgentPackage: vi.fn(), publishAgentPackageFromGitDir: vi.fn() }));
vi.mock("../install-from-package", () => ({ installAgentFromPackage: vi.fn() }));
vi.mock("@cinatra-ai/registries", () => ({ isSafePathSegment: (s: unknown): boolean => typeof s === "string" && s !== "." && s !== ".." && /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9-])?$/.test(s), assertSafePathSegment: (s: unknown, label = "path segment"): void => { const ok = typeof s === "string" && s !== "." && s !== ".." && /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9-])?$/.test(s); if (!ok) throw new Error("unsafe " + label + ": " + JSON.stringify(s)); }, listAgentPackages: vi.fn() }));
vi.mock("../verdaccio/publish-metadata", () => ({ derivePublishMetadataFromSnapshot: vi.fn() }));
vi.mock("@cinatra-ai/skills", () => ({ upsertSkill: vi.fn(), parseFrontmatter: vi.fn(() => ({ frontmatter: {}, body: "" })) }));
vi.mock("@cinatra-ai/objects", () => ({ createDeterministicObjectsClient: vi.fn() }));
vi.mock("../review-task-actions", () => ({ approveReviewTaskInternal: vi.fn() }));
vi.mock("@/lib/primitive-handlers", () => ({ collectAllPrimitiveHandlers: vi.fn(() => ({})) }));
vi.mock("../agent-runtime-mount", () => ({ resolveAgentRuntimeMountDir: vi.fn(), resolveDevExtensionSourceRoot: vi.fn() }));

const REMOVED = ["agent_compile", "agent_save", "agent_template_duplicate"] as const;
const REPO_ROOT = resolve(__dirname, "../../../..");
const SRC_DIR = join(REPO_ROOT, "packages/agents/src");

/** The names that write an `agent_templates` row (see the header). */
const ROW_WRITE_ROAD =
  /^(?:createAgentTemplate|createLocalAgentTemplateVersion|upsert(?:External|BuiltInAssistant)AgentTemplate|importAgent\w*|ensureAgentPackage\w*)$/;

/** The registry install road: it takes a published package name as a required
 *  input and reads the row from that package. Not followed. */
const REGISTRY_INSTALL_ROADS = new Set(["install-from-package.ts#installAgentFromPackage"]);

/** The registered tool maps. A call into one dispatches to a registered tool,
 *  and every registered tool is checked on its own, so the walk does not
 *  expand them. */
const TOOL_MAPS = new Set([
  "mcp/handlers.ts#createAgentBuilderPrimitiveHandlers",
  "mcp/handlers.ts#createAgentsPrimitiveHandlers",
  "mcp/extension-creation-request-handlers.ts#createExtensionCreationRequestHandlers",
]);

/** The modules of packages/agents/src, by their path below it. */
function agentSources(): Map<string, string> {
  const sources = new Map<string, string>();
  for (const path of readdirSync(SRC_DIR, { recursive: true, encoding: "utf8" })) {
    if (!/\.tsx?$/.test(path) || /(^|\/)__tests__\/|\.test\.tsx?$|\.d\.ts$/.test(path)) continue;
    sources.set(path, readFileSync(join(SRC_DIR, path), "utf8"));
  }
  return sources;
}

/** The `@cinatra-ai/agents/...` names that tsconfig maps to another file name. */
function packageAliases(): Record<string, string> {
  const { config } = ts.readConfigFile(join(REPO_ROOT, "tsconfig.json"), ts.sys.readFile);
  return Object.fromEntries(
    Object.entries(config.compilerOptions.paths as Record<string, string[]>)
      .filter(([spec]) => spec.startsWith("@cinatra-ai/agents"))
      .map(([spec, [target]]) => [spec, target!.replace("./packages/agents/src/", "")]),
  );
}

type Binding = { spec: string | null; name: string };
type Module = {
  /** The top-level functions, variables and classes, by name. */
  units: Map<string, ts.Node>;
  /** Imported names (`import { a as b }`, default imports). */
  imports: Map<string, Binding>;
  /** `import * as b` and `export * as b`. */
  namespaces: Map<string, string>;
  /** `export { a as b }`, with or without `from`. */
  passOn: Map<string, Binding>;
  /** `export * from`. */
  passAll: string[];
  /** The names of this module that another module can read. */
  exports: Set<string>;
};
type Code = [mod: string, node: ts.Node];

function parseModule(path: string, source: string): Module {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const m: Module = { units: new Map(), imports: new Map(), namespaces: new Map(), passOn: new Map(), passAll: [], exports: new Set() };
  const isExport = (s: ts.Statement) =>
    ts.canHaveModifiers(s) && (ts.getModifiers(s)?.some((x) => x.kind === ts.SyntaxKind.ExportKeyword) ?? false);
  const bound = (name: ts.BindingName): string[] =>
    ts.isIdentifier(name) ? [name.text] : name.elements.flatMap((e) => (ts.isBindingElement(e) ? bound(e.name) : []));
  for (const s of file.statements) {
    if (ts.isFunctionDeclaration(s) || ts.isClassDeclaration(s)) {
      m.units.set(s.name?.text ?? "default", s);
      if (isExport(s)) m.exports.add(s.name?.text ?? "default");
      if (s.name && s.modifiers?.some((x) => x.kind === ts.SyntaxKind.DefaultKeyword)) {
        m.passOn.set("default", { spec: null, name: s.name.text });
      }
    } else if (ts.isVariableStatement(s)) {
      for (const d of s.declarationList.declarations) {
        for (const name of bound(d.name)) {
          m.units.set(name, d);
          if (isExport(s)) m.exports.add(name);
        }
      }
    } else if (ts.isExportAssignment(s)) {
      m.units.set("default", s);
      m.exports.add("default");
      if (ts.isIdentifier(s.expression)) m.exports.add(s.expression.text);
    } else if (ts.isImportDeclaration(s)) {
      const spec = (s.moduleSpecifier as ts.StringLiteral).text;
      const clause = s.importClause;
      if (clause?.name) m.imports.set(clause.name.text, { spec, name: "default" });
      const named = clause?.namedBindings;
      if (named && ts.isNamespaceImport(named)) m.namespaces.set(named.name.text, spec);
      else for (const e of named?.elements ?? []) m.imports.set(e.name.text, { spec, name: (e.propertyName ?? e.name).text });
    } else if (ts.isExportDeclaration(s)) {
      const spec = s.moduleSpecifier ? (s.moduleSpecifier as ts.StringLiteral).text : null;
      if (!s.exportClause) m.passAll.push(spec!);
      else if (ts.isNamespaceExport(s.exportClause)) m.namespaces.set(s.exportClause.name.text, spec!);
      else {
        for (const e of s.exportClause.elements) {
          m.passOn.set(e.name.text, { spec, name: (e.propertyName ?? e.name).text });
          if (spec === null) m.exports.add((e.propertyName ?? e.name).text);
        }
      }
    }
  }
  return m;
}

/** The names a piece of code takes from one `import()`, or "all" when it uses
 *  the module in a form that cannot be read name by name. */
function namesTaken(call: ts.CallExpression, scope: ts.Node): string[] | "all" {
  let outer: ts.Node = call;
  let awaited = false;
  while (ts.isAwaitExpression(outer.parent) || ts.isParenthesizedExpression(outer.parent)) {
    awaited ||= ts.isAwaitExpression(outer.parent);
    outer = outer.parent;
  }
  const use = outer.parent;
  if (!awaited) return "all";
  if (ts.isPropertyAccessExpression(use)) return [use.name.text];
  if (!ts.isVariableDeclaration(use) || ts.isSourceFile(use.parent.parent.parent)) return "all";
  if (ts.isObjectBindingPattern(use.name)) {
    const elements = use.name.elements;
    return elements.some((e) => e.dotDotDotToken) ? "all" : elements.map((e) => (e.propertyName ?? e.name).getText());
  }
  if (!ts.isIdentifier(use.name)) return "all";
  const alias = use.name.text;
  const names: string[] = [];
  let whole = false;
  const visit = (n: ts.Node) => {
    if (ts.isIdentifier(n) && n.text === alias && n !== use.name) {
      if (ts.isPropertyAccessExpression(n.parent) && n.parent.expression === n) names.push(n.parent.name.text);
      else if (!(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n)) whole = true;
    }
    ts.forEachChild(n, visit);
  };
  visit(scope);
  return whole ? "all" : names;
}

/** True for an identifier that reads a binding (not a declared or property name). */
function isReference(n: ts.Identifier): boolean {
  const p = n.parent;
  if (ts.isShorthandPropertyAssignment(p)) return true;
  if (ts.isBindingElement(p)) return p.initializer === n;
  return (p as { name?: ts.Node }).name !== n;
}

/** The walk over `sources`: what a piece of code reaches, function by function,
 *  through static imports, `import()` and names passed on. */
function makeWalk(sources: Map<string, string>, aliases: Record<string, string> = {}) {
  const parsed = new Map<string, Module>();
  const moduleAt = (path: string): Module => {
    let m = parsed.get(path);
    if (!m) parsed.set(path, (m = parseModule(path, sources.get(path)!)));
    return m;
  };

  /** The module of packages/agents/src that a specifier names, else null. */
  const resolveModule = (from: string, spec: string): string | null => {
    let base: string;
    if (spec.startsWith(".")) base = posix.join(posix.dirname(from), spec);
    else if (spec === "@cinatra-ai/agents" || spec.startsWith("@cinatra-ai/agents/")) {
      base = aliases[spec] ?? (spec.slice("@cinatra-ai/agents/".length) || "index");
    } else return null;
    if (base.startsWith("..")) return null;
    const found = [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`].find((p) => sources.has(p));
    if (found) return found;
    if (/\.(json|css)$/.test(base)) return null;
    throw new Error(`the walk cannot read ${spec}, imported by ${from}`);
  };

  /** Where a name that a module declares or passes on is written. */
  const lookUp = (mod: string, name: string, seen = new Set<string>()): Array<[string, string]> => {
    if (seen.has(`${mod}#${name}`)) return [];
    seen.add(`${mod}#${name}`);
    const m = moduleAt(mod);
    const passed = m.passOn.get(name);
    // `export { a as b }` without `from` names what `a` is in this module.
    const here = passed?.spec === null ? passed.name : name;
    if (m.units.has(here)) return [[mod, here]];
    const binding = passed && passed.spec !== null ? passed : m.imports.get(here);
    if (binding) {
      const target = resolveModule(mod, binding.spec!);
      return target ? lookUp(target, binding.name, seen) : [];
    }
    const namespace = m.namespaces.get(here);
    if (namespace) {
      const target = resolveModule(mod, namespace);
      return target ? exported(target).flatMap((n) => lookUp(target, n, seen)) : [];
    }
    return m.passAll.flatMap((spec) => {
      const target = resolveModule(mod, spec);
      return target ? lookUp(target, name, seen) : [];
    });
  };

  const exported = (mod: string, seen = new Set<string>()): string[] => {
    if (seen.has(mod)) return [];
    seen.add(mod);
    const m = moduleAt(mod);
    const passed = m.passAll.flatMap((spec) => {
      const target = resolveModule(mod, spec);
      return target ? exported(target, seen) : [];
    });
    return [...m.units.keys(), ...m.passOn.keys(), ...m.namespaces.keys(), ...passed];
  };

  /** The first node of a piece of code that `is` accepts. */
  const find = (root: ts.Node, is: (n: ts.Node) => boolean): ts.Node | undefined =>
    is(root) ? root : ts.forEachChild(root, (n) => find(n, is));

  /** The expressions a function gives back. */
  const results = (unit: ts.Node): ts.Expression[] => {
    const out: ts.Expression[] = [];
    const visit = (n: ts.Node) => {
      if (ts.isReturnStatement(n) && n.expression) out.push(n.expression);
      if (ts.isArrowFunction(n) && !ts.isBlock(n.body)) out.push(n.body);
      ts.forEachChild(n, visit);
    };
    visit(unit);
    return out;
  };

  /** True when an expression is the agent table: a string that names it, the
   *  schema's `agentTemplates`, a name declared as either, or a call that is
   *  handed it or gives it back. */
  const isAgentTable = (mod: string, scope: ts.Node, e: ts.Node, seen = new Set<ts.Node>()): boolean => {
    if (seen.has(e)) return false;
    seen.add(e);
    const again = (n: ts.Node, at = mod, within = scope) => isAgentTable(at, within, n, seen);
    const unitsNamed = (name: string) =>
      lookUp(mod, name).map(([at, unit]) => ({ at, unit, node: moduleAt(at).units.get(unit)! }));
    if (ts.isStringLiteralLike(e) || ts.isTemplateExpression(e)) return /\bagent_templates\b/.test(e.getText());
    if (ts.isPropertyAccessExpression(e)) return e.name.text === "agentTemplates";
    if (ts.isIdentifier(e)) {
      if (e.text === "agentTemplates" || moduleAt(mod).imports.get(e.text)?.name === "agentTemplates") return true;
      const declares = (name: string) => (n: ts.Node) =>
        (ts.isBindingElement(n) || ts.isVariableDeclaration(n)) && n.name.getText() === name;
      const own = find(scope, declares(e.text));
      const places = own
        ? [{ at: mod, within: scope, d: own }]
        : unitsNamed(e.text).map(({ at, unit, node }) => ({ at, within: node, d: find(node, declares(unit)) ?? node }));
      return places.some(({ at, within, d }) =>
        ts.isBindingElement(d)
          ? (d.propertyName ?? d.name).getText() === "agentTemplates"
          : ts.isVariableDeclaration(d) && !!d.initializer && again(d.initializer, at, within),
      );
    }
    if (ts.isCallExpression(e)) {
      if (e.arguments.some((a) => again(a))) return true;
      if (!ts.isIdentifier(e.expression)) return false;
      return unitsNamed(e.expression.text).some(({ at, node }) => results(node).some((r) => again(r, at, node)));
    }
    if (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isNonNullExpression(e) || ts.isAwaitExpression(e)) {
      return again(e.expression);
    }
    if (ts.isBinaryExpression(e)) return again(e.left) || again(e.right);
    if (ts.isConditionalExpression(e)) return again(e.whenTrue) || again(e.whenFalse);
    return false;
  };

  /** True when this node inserts a row into the agent table: the query builder,
   *  or a statement in SQL, each `INSERT INTO` of it read. */
  const insertsRow = (mod: string, scope: ts.Node, n: ts.Node): boolean => {
    if (ts.isCallExpression(n)) {
      const call = n.expression;
      if (!ts.isPropertyAccessExpression(call) || call.name.text !== "insert") return false;
      return n.arguments.length > 0 && isAgentTable(mod, scope, n.arguments[0]!);
    }
    if (!ts.isStringLiteralLike(n) && !ts.isTemplateExpression(n)) return false;
    // The statement, each `${…}` of it marked by its place.
    const spans = ts.isTemplateExpression(n) ? [...n.templateSpans] : [];
    const text = ts.isTemplateExpression(n)
      ? n.head.text + spans.map((span, i) => `§${i}§${span.literal.text}`).join("")
      : n.text;
    return [...text.matchAll(/\binsert\s+into\s+([^\s(]+)/gi)].some(
      ([, target]) =>
        /\bagent_templates\b/.test(target!) ||
        [...target!.matchAll(/§(\d+)§/g)].some(([, i]) => isAgentTable(mod, scope, spans[Number(i)]!.expression)),
    );
  };

  /** The exported functions of the sources that insert into the agent table,
   *  one the module keeps to itself counted as those of the module that use it. */
  const inserters = (): string[] => {
    const names = new Set<string>();
    for (const mod of sources.keys()) {
      const m = moduleAt(mod);
      const some = (unit: ts.Node, is: (n: ts.Node) => boolean): boolean =>
        is(unit) || (ts.forEachChild(unit, (n) => some(n, is) || undefined) ?? false);
      const queue = [...m.units].filter(([, unit]) => some(unit, (n) => insertsRow(mod, unit, n))).map(([name]) => name);
      const seen = new Set<string>();
      while (queue.length > 0) {
        const name = queue.pop()!;
        if (seen.has(name)) continue;
        seen.add(name);
        if (m.exports.has(name)) names.add(name);
        else {
          for (const [user, unit] of m.units) {
            if (some(unit, (n) => ts.isIdentifier(n) && n.text === name && isReference(n))) queue.push(user);
          }
        }
      }
    }
    return [...names].sort();
  };

  /** The row-write roads reached from these pieces of code. */
  const roadsFrom = (roots: Code[]): string[] => {
    const seen = new Set<ts.Node>();
    const roads = new Set<string>();
    const queue = [...roots];
    while (queue.length > 0) {
      const [mod, scope] = queue.pop()!;
      if (seen.has(scope)) continue;
      seen.add(scope);
      const m = moduleAt(mod);
      const road = (name: string) => {
        if (ROW_WRITE_ROAD.test(name)) roads.add(name);
      };
      const follow = (target: string, name: string) => {
        for (const [at, unit] of lookUp(target, name)) {
          road(unit);
          const key = `${at}#${unit}`;
          if (!REGISTRY_INSTALL_ROADS.has(key) && !TOOL_MAPS.has(key)) queue.push([at, moduleAt(at).units.get(unit)!]);
        }
      };
      const visit = (n: ts.Node) => {
        // `extends Base` is counted as a type node by the parser, but it is code.
        const typeOnly = ts.isTypeNode(n) && !ts.isExpressionWithTypeArguments(n);
        if (typeOnly || ts.isInterfaceDeclaration(n) || ts.isTypeAliasDeclaration(n)) return;
        if (insertsRow(mod, scope, n)) roads.add("insert(agentTemplates)");
        const loads =
          ts.isCallExpression(n) &&
          (n.expression.kind === ts.SyntaxKind.ImportKeyword || n.expression.getText() === "require");
        if (loads) {
          const arg = n.arguments[0]!;
          if (!ts.isStringLiteralLike(arg)) roads.add(`import(${arg.getText()})`);
          else {
            const target = resolveModule(mod, arg.text);
            if (target) {
              const taken = n.expression.kind === ts.SyntaxKind.ImportKeyword ? namesTaken(n, scope) : "all";
              for (const name of taken === "all" ? exported(target) : taken) {
                road(name);
                follow(target, name);
              }
            }
          }
        } else if (ts.isCallExpression(n)) {
          const callee = ts.isPropertyAccessExpression(n.expression) ? n.expression.name.text : n.expression.getText();
          road(callee);
        }
        if (ts.isIdentifier(n) && isReference(n)) {
          const imported = m.imports.get(n.text);
          road(imported?.name ?? n.text);
          const namespace = m.namespaces.get(n.text);
          if (namespace) {
            const target = resolveModule(mod, namespace);
            const use = n.parent;
            const taken = ts.isPropertyAccessExpression(use) && use.expression === n ? [use.name.text] : null;
            if (target) for (const name of taken ?? exported(target)) follow(target, name);
          } else if (m.units.has(n.text) || imported) {
            follow(mod, n.text);
          }
        }
        ts.forEachChild(n, visit);
      };
      visit(scope);
    }
    return [...roads].sort();
  };

  /** Each tool of a tool map with the code its entry runs: the entry, and what
   *  the map's function states beside the returned object. */
  const toolsOfMap = (key: string): Array<[string, Code[]]> => {
    const [mod, name] = key.split("#") as [string, string];
    const map = moduleAt(mod).units.get(name) as ts.FunctionDeclaration;
    const statements = map.body!.statements;
    const beside: Code[] = statements.filter((s) => !ts.isReturnStatement(s)).map((s) => [mod, s]);
    let returned = statements.find(ts.isReturnStatement)!.expression!;
    while (ts.isAsExpression(returned) || ts.isSatisfiesExpression(returned) || ts.isParenthesizedExpression(returned)) {
      returned = returned.expression;
    }
    if (!ts.isObjectLiteralExpression(returned)) throw new Error(`the walk cannot read the tools of ${key}`);
    return returned.properties.map((p) => [
      (p.name as ts.Identifier).text,
      [[mod, ts.isPropertyAssignment(p) ? p.initializer : p], ...beside],
    ]);
  };

  const roadsOfUnit = (mod: string, name: string) => roadsFrom([[mod, moduleAt(mod).units.get(name)!]]);

  return { roadsFrom, roadsOfUnit, toolsOfMap, inserters };
}

/** Made-up modules for the walk: a tool in mcp/ and a writer outside it, in
 *  each form in which a function of one module reaches one of another. The
 *  third entry is what the walk must report, when not `createAgentTemplate`. */
const WRITER = `export async function copyAsCaller() { await createAgentTemplate({ name: "Tally Sketch Agent" }); }`;
const tool = (body: string, top = "") => `${top}\nexport async function tool() { ${body} }`;
const MADE_UP_WRITES: Array<[string, Record<string, string>, string?]> = [
  ["a named import", { "mcp/made-up.ts": tool("await copyAsCaller();", `import { copyAsCaller } from "../change";`) }],
  ["a renamed import", { "mcp/made-up.ts": tool("await copy();", `import { copyAsCaller as copy } from "../change";`) }],
  ["a default import", {
    "mcp/made-up.ts": tool("await copy();", `import copy from "../copy";`),
    "copy.ts": `export default async function copyAsCaller() { await createAgentTemplate({}); }`,
  }],
  ["a namespace import", { "mcp/made-up.ts": tool("await change.copyAsCaller();", `import * as change from "../change";`) }],
  ["an awaited import taken apart", { "mcp/made-up.ts": tool(`const { copyAsCaller } = await import("../change"); await copyAsCaller();`) }],
  ["an awaited import under a new name", { "mcp/made-up.ts": tool(`const { copyAsCaller: copy } = await import("../change"); await copy();`) }],
  ["an awaited import kept whole", { "mcp/made-up.ts": tool(`const change = await import("../change"); await change.copyAsCaller();`) }],
  ["an awaited import handed on", { "mcp/made-up.ts": tool(`const change = await import("../change"); await run(change);`) }],
  ["an awaited import used in place", { "mcp/made-up.ts": tool(`await (await import("../change")).copyAsCaller();`) }],
  ["a list of imports", { "mcp/made-up.ts": tool(`const [change] = await Promise.all([import("../change")]); await change.copyAsCaller();`) }],
  ["an import with then", { "mcp/made-up.ts": tool(`await import("../change").then((change) => change.copyAsCaller());`) }],
  ["a function handed on as a value", { "mcp/made-up.ts": tool("await withLock(copyAsCaller);", `import { copyAsCaller } from "../change";`) }],
  ["a helper of a second module", {
    "mcp/made-up.ts": tool(`const { relay } = await import("../relay"); await relay();`),
    "relay.ts": `import { copyAsCaller } from "./change";\nexport const relay = async () => copyAsCaller();`,
  }],
  ["a name another module passes on", {
    "mcp/made-up.ts": tool("await copy();", `import { copy } from "../barrel";`),
    "barrel.ts": `export { copyAsCaller as copy } from "./change";`,
  }],
  ["a module another module passes on whole", {
    "mcp/made-up.ts": tool("await copyAsCaller();", `import { copyAsCaller } from "../barrel";`),
    "barrel.ts": `export * from "./change";`,
  }],
  ["the package's own name", {
    "mcp/made-up.ts": tool(`const { copyAsCaller } = await import("@cinatra-ai/agents"); await copyAsCaller();`),
    "index.ts": `export * from "./change";`,
  }],
  ["a name imported and passed on", {
    "mcp/made-up.ts": tool("await copyAsCaller();", `import { copyAsCaller } from "../barrel";`),
    "barrel.ts": `import { copyAsCaller } from "./change";\nexport { copyAsCaller };`,
  }],
  ["an object of another module", {
    "mcp/made-up.ts": tool("await roads.copy();", `import { roads } from "../roads";`),
    "roads.ts": `export const roads = { copy: async () => createAgentTemplate({}) };`,
  }],
  ["a class that extends one of another module", {
    "mcp/made-up.ts": tool("class Copy extends Base {} await new Copy().run();", `import { Base } from "../base";`),
    "base.ts": `export class Base { async run() { await createAgentTemplate({}); } }`,
  }],
  ["a required module", { "mcp/made-up.ts": tool(`const change = require("../change"); await change.copyAsCaller();`) }],
  ["an import at the top of a module", { "mcp/made-up.ts": tool("await change.copyAsCaller();", `const change = await import("../change");`) }],
  ["an insert under another name of the table", {
    "mcp/made-up.ts": tool("await copyAsCaller();", `import { copyAsCaller } from "../insert";`),
    "insert.ts": `import { agentTemplates as rows } from "./schema";\nexport const copyAsCaller = async () => db.insert(rows).values({});`,
    "schema.ts": `export const agentTemplates = {};`,
  }, "insert(agentTemplates)"],
  ["a statement in SQL", {
    "mcp/made-up.ts": tool("await copyAsCaller();", `import { copyAsCaller } from "../insert";`),
    "insert.ts": "export const copyAsCaller = async () => pool.query(`INSERT INTO ${schema}.agent_templates (id) VALUES ($1)`);",
  }, "insert(agentTemplates)"],
  ["a statement in SQL with the table held in a name", {
    "mcp/made-up.ts": tool("await copyAsCaller();", `import { copyAsCaller } from "../insert";`),
    "insert.ts": [
      "export async function copyAsCaller() {",
      '  const table = sql.raw(`"${schema}"."agent_templates"`);',
      "  await db.execute(sql`INSERT INTO ${table} (id) VALUES (1)`);",
      "}",
    ].join("\n"),
  }, "insert(agentTemplates)"],
  ["a statement in SQL with the table named in another module", {
    "mcp/made-up.ts": tool("await copyAsCaller();", `import { copyAsCaller } from "../insert";`),
    "insert.ts": 'import { TABLE } from "./table";\nexport const copyAsCaller = async () => pool.query(`insert into ${TABLE} (id) values (1)`);',
    "table.ts": `export const TABLE = "agent_templates";`,
  }, "insert(agentTemplates)"],
  ["an insert under a second name of the table", {
    "mcp/made-up.ts": tool("await copyAsCaller();", `import { copyAsCaller } from "../insert";`),
    "insert.ts": "const templates = agentTemplates;\nexport async function copyAsCaller() { const t = templates; await db.insert(t).values({}); }",
  }, "insert(agentTemplates)"],
  ["an insert under a name taken from an awaited import", {
    "mcp/made-up.ts": tool("await copyAsCaller();", `import { copyAsCaller } from "../insert";`),
    "insert.ts": `export async function copyAsCaller() { const { agentTemplates: t } = await import("./schema"); await db.insert(t).values({}); }`,
    "schema.ts": `export const agentTemplates = {};`,
  }, "insert(agentTemplates)"],
  ["an insert into a table that its declaration names", {
    "mcp/made-up.ts": tool("await copyAsCaller();", `import { copyAsCaller } from "../insert";`),
    "insert.ts": `const rows = cinatraSchema.table("agent_templates", {});\nexport const copyAsCaller = async () => db.insert(rows).values({});`,
  }, "insert(agentTemplates)"],
  ["a statement that inserts a second time", {
    "mcp/made-up.ts": tool("await copyAsCaller();", `import { copyAsCaller } from "../insert";`),
    "insert.ts":
      "export const copyAsCaller = async () => db.execute(sql`WITH v AS (INSERT INTO ${versions} (id) VALUES (1)) INSERT INTO ${schema}.agent_templates (id) VALUES (2)`);",
  }, "insert(agentTemplates)"],
  ["a statement with a table that a function gives back", {
    "mcp/made-up.ts": tool("await copyAsCaller();", `import { copyAsCaller } from "../insert";`),
    "insert.ts": [
      `const templates = () => sql.raw('"s"."agent_templates"');`,
      "export const copyAsCaller = async () => db.execute(sql`INSERT INTO ${templates()} (id) VALUES (1)`);",
    ].join("\n"),
  }, "insert(agentTemplates)"],
  ["an insert into the table", {
    "mcp/made-up.ts": tool("await copyAsCaller();", `import { copyAsCaller } from "../insert";`),
    "insert.ts": `export async function copyAsCaller() { await db.insert(agentTemplates).values({}); }`,
  }, "insert(agentTemplates)"],
  ["a computed import path", { "mcp/made-up.ts": tool(`const change = await import(path); await change.run();`) }, "import(path)"],
  ["an install-road name in another module", {
    "mcp/made-up.ts": tool(`const { installAgentFromPackage } = await import("../change-install"); await installAgentFromPackage();`),
    "change-install.ts": `export async function installAgentFromPackage() { await createAgentTemplate({}); }`,
  }],
];
const madeUpWalk = (modules: Record<string, string>) => makeWalk(new Map(Object.entries({ "change.ts": WRITER, ...modules })));

/** An archive whose package.json carries `name` as it is (`undefined` leaves
 *  the field out). */
function archiveNamed(name: unknown): string {
  return createZipBuffer([
    {
      name: "cinatra/oas.json",
      content: JSON.stringify({ agentspec_version: "26.1.0", component_type: "Flow", name: "Tally Sketch Agent" }),
    },
    { name: "manifest.json", content: JSON.stringify({ version: 1 }) },
    {
      name: "package.json",
      content: JSON.stringify({ name, version: "0.2.0", license: "Apache-2.0", cinatra: { type: "flow" } }),
    },
  ]).toString("base64");
}

function archive(pkgName: string | null): string {
  const files = [
    {
      name: "cinatra/oas.json",
      content: JSON.stringify({ agentspec_version: "26.1.0", component_type: "Flow", name: "Tally Sketch Agent" }),
    },
    { name: "manifest.json", content: JSON.stringify({ version: 1 }) },
  ];
  if (pkgName !== null) {
    files.push({
      name: "package.json",
      content: JSON.stringify({ name: pkgName, version: "0.2.0", license: "Apache-2.0", cinatra: { type: "flow" } }),
    });
  }
  return createZipBuffer(files).toString("base64");
}

const actor = { actorType: "user" as const, source: "mcp" as const, userId: "u-admin", platformRole: "platform_admin" };
const request = (primitiveName: string, input: Record<string, unknown>) => ({
  primitiveName,
  input,
  actor,
  mode: "deterministic" as const,
});

/** For each tool that reaches a row-write road: a write without a package and
 *  the same write with one. A new tool that reaches such a road fails the list
 *  check below until it gets an entry here and passes the behaviour check. */
const PACKAGELESS_WRITES: Record<string, { packageless: () => Record<string, unknown>; packaged: () => Record<string, unknown> }> = {
  agent_import: {
    packageless: () => ({ zipBase64: archive(null) }),
    packaged: () => ({ zipBase64: archive(PKG) }),
  },
};

/** Every form of a missing package name. Only `@vendor/slug` is a package
 *  identity; each other form must be refused like a missing one. */
const NOT_A_PACKAGE_NAME: Array<[string, unknown]> = [
  ["no name field", undefined],
  ["a number", 7],
  ["an empty name", ""],
  ["a blank name", "   "],
  ["an unscoped name", "tally-sketch-agent"],
  ["a scope with no slug", "@quillbrook-labs"],
  ["an empty slug", "@quillbrook-labs/"],
  ["an empty scope", "@/tally-sketch-agent"],
  ["a second slash", "@quillbrook-labs/tally/sketch"],
  ["upper case letters", "@Quillbrook-Labs/Tally-Sketch-Agent"],
  ["no at sign", "quillbrook-labs/tally-sketch-agent"],
  ["a blank after the slug", "@quillbrook-labs/tally-sketch-agent "],
];

type ToolHandler = (req: unknown) => Promise<unknown>;

/** The tools the agents MCP registry registers (mcp/registry.ts). */
async function registeredTools(): Promise<Record<string, ToolHandler>> {
  const mod = await import("../mcp/handlers");
  const proposals = await import("../mcp/extension-creation-request-handlers");
  return {
    ...(mod.createAgentsPrimitiveHandlers() as unknown as Record<string, ToolHandler>),
    ...mod.createAgentBuilderPrimitiveHandlers(),
    ...(proposals.createExtensionCreationRequestHandlers() as unknown as Record<string, ToolHandler>),
  };
}

beforeEach(() => {
  createTemplate.mockClear();
  updateTemplate.mockClear();
  createVersion.mockClear();
  readTemplateByName.mockReset();
  readTemplateByName.mockResolvedValue(null);
});

describe("cinatra#6311: no MCP tool writes an agent row without a package", () => {
  it("the agents handler maps do not register the removed tools", async () => {
    const names = Object.keys(await registeredTools());
    expect(names).toContain("agent_run");
    for (const name of REMOVED) expect(names, name).not.toContain(name);
  });

  it("the tools walked here are the tools the agents MCP registry registers", async () => {
    const { registerAgentBuilderPrimitives } = await import("../mcp/registry");
    const registered: string[] = [];
    await registerAgentBuilderPrimitives({
      registerTool: (name: string) => {
        registered.push(name);
      },
    } as never);
    expect(registered.sort()).toEqual(Object.keys(await registeredTools()).sort());
    for (const name of REMOVED) expect(registered, name).not.toContain(name);
  });

  it("the tool metadata does not describe the removed tools", async () => {
    const { AGENT_BUILDER_TOOL_META, AGENTS_TOOL_META } = await import("../mcp/schemas");
    for (const name of REMOVED) {
      expect(Object.keys(AGENT_BUILDER_TOOL_META), name).not.toContain(name);
      expect(Object.keys(AGENTS_TOOL_META), name).not.toContain(name);
    }
  });

  it("the authz inventory does not list the removed tools", () => {
    const inventory = readFileSync(join(REPO_ROOT, "src/lib/authz/__generated__/inventory.json"), "utf8");
    const augment = readFileSync(join(REPO_ROOT, "src/lib/authz/inventory-augment.ts"), "utf8");
    for (const name of REMOVED) {
      expect(inventory, name).not.toContain(`"${name}"`);
      expect(augment, name).not.toMatch(new RegExp(`^\\s*${name}:`, "m"));
    }
  });

  it.each(MADE_UP_WRITES)("the walk finds a row write behind %s", (_form, modules, road = "createAgentTemplate") => {
    expect(madeUpWalk(modules).roadsOfUnit("mcp/made-up.ts", "tool")).toEqual([road]);
  });

  it("every function of the agents package that inserts an agent row is a name the walk looks for", () => {
    const inserters = makeWalk(agentSources(), packageAliases()).inserters();
    expect(inserters).toEqual(["createAgentTemplate", "upsertBuiltInAssistantAgentTemplate", "upsertExternalAgentTemplate"]);
    for (const name of inserters) expect(name).toMatch(ROW_WRITE_ROAD);
  }, 60_000);

  it.each([
    [
      "a statement that reads it",
      "export const keep = async () => pool.query(`INSERT INTO ${schema}.agent_versions (id) SELECT id FROM ${schema}.agent_templates`);",
    ],
    [
      "a table declared with a reference to it",
      `const runs = cinatraSchema.table("agent_runs", { templateId: text().references(() => agentTemplates.id) });\nexport const keep = async () => db.insert(runs).values({});`,
    ],
  ])("an insert into another table is not an agent row: %s", (_form, source) => {
    const walk = madeUpWalk({ "mcp/made-up.ts": tool("await keep();", `import { keep } from "../keep";`), "keep.ts": source });
    expect(walk.roadsOfUnit("mcp/made-up.ts", "tool")).toEqual([]);
  });

  it("the walk follows neither the registry install road nor a function nothing reaches", () => {
    const walk = madeUpWalk({
      "mcp/made-up.ts": tool(
        "await installAgentFromPackage(); await change.read();",
        `import { installAgentFromPackage } from "../install-from-package";\nimport * as change from "../change";`,
      ),
      "install-from-package.ts": `export async function installAgentFromPackage() { await createAgentTemplate({}); }`,
      "change.ts": `${WRITER}\nexport async function read() {}`,
    });
    expect(walk.roadsOfUnit("mcp/made-up.ts", "tool")).toEqual([]);
  });

  it("the tools that reach a row-write road are exactly the ones whose package-less write is checked", async () => {
    const walk = makeWalk(agentSources(), packageAliases());
    const tools = [...TOOL_MAPS].flatMap((map) => walk.toolsOfMap(map));
    // Every registered tool is walked, each from its own entry.
    expect(tools.map(([name]) => name).sort()).toEqual(Object.keys(await registeredTools()).sort());
    const writers = Object.fromEntries(
      tools.map(([name, code]) => [name, walk.roadsFrom(code)] as const).filter(([, roads]) => roads.length > 0),
    );
    expect(Object.keys(writers).sort(), JSON.stringify(writers)).toEqual(Object.keys(PACKAGELESS_WRITES).sort());
  }, 60_000);

  it.each(NOT_A_PACKAGE_NAME)(
    "agent_import refuses a package.json with %s and writes nothing",
    async (_form, name) => {
      const handler = (await registeredTools())["agent_import"]!;
      const result = (await handler(request("agent_import", { zipBase64: archiveNamed(name) }))) as { error?: string };
      expect(result.error ?? "").toMatch(/no package name/);
      expect(createTemplate).not.toHaveBeenCalled();
      expect(updateTemplate).not.toHaveBeenCalled();
      expect(createVersion).not.toHaveBeenCalled();
    },
  );

  for (const [tool, writes] of Object.entries(PACKAGELESS_WRITES)) {
    it(`${tool} refuses a write without a package and writes nothing`, async () => {
      const handler = (await registeredTools())[tool]!;
      const result = (await handler(request(tool, writes.packageless()))) as { error?: string };
      expect(result.error ?? "").toMatch(/no package name/);
      expect(createTemplate).not.toHaveBeenCalled();
      expect(updateTemplate).not.toHaveBeenCalled();
      expect(createVersion).not.toHaveBeenCalled();
    });

    it(`${tool} with a named package reaches the row write under that package`, async () => {
      const handler = (await registeredTools())[tool]!;
      const result = (await handler(request(tool, writes.packaged()))) as { error?: string };
      expect(result.error).toBeUndefined();
      expect(createTemplate).toHaveBeenCalledTimes(1);
      expect((createTemplate.mock.calls[0]![0] as { packageName?: unknown }).packageName).toBe(PKG);
    });
  }
});

describe("the chat prompt follows the removed tools (cinatra#6311)", () => {
  it("the extension implementation policy names none of the removed tools and still names the package-authoring tools", async () => {
    const { buildExtensionImplementationConfirmationPolicy } = await import(
      "@/app/api/chat/extension-confirmation"
    );
    const policy = buildExtensionImplementationConfirmationPolicy();
    for (const name of REMOVED) expect(policy).not.toContain(name);
    expect(policy).toContain("agent_source_write_files");
    expect(policy).toContain("agent_registry_publish");
  });
});
