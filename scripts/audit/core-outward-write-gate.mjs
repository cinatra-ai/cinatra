#!/usr/bin/env node
/**
 * Core puts nothing into an outside system itself (cinatra#7962, first stage; epic cinatra#7956; the project tools: cinatra#8001).
 *
 * THE RULE. An agent puts something into an outside system: a step of its flow calls the tool of a
 * connector, and core carries that call. Core does not start such a write on its own.
 *
 * WHAT IT JUDGES. Files, by the module they import, as TypeScript resolves the import. A tracked `.ts`,
 * `.tsx` or `.d.ts` file under src/ and packages/ (without tests) must stand on the list when it takes
 * a WRITER or a CONTRACT from a module by a named import, or takes the very file that declares one as a
 * whole. Both sets are fixed below; what counts is the declaration, never the name used in the file. A
 * WRITER counts by value only, a CONTRACT also as a type. The check does not read their calls.
 * Of the client that manages the connection of a site, a file may take everything but the MEMBERS that
 * change the site: each place that takes one of those out of its object counts, a further one in the
 * same file as `<member> #2`.
 * The capability ids of the project tools (PROJECT_IDS) also count when they are written out as a string.
 * packages/sdk-extensions declares the contracts and is not read. A declaration of a table of
 * PROJECT_TABLES counts too, as `table <name>`; a further one in the same file as `table <name> #2`
 * (cinatra#8001). So does a type, an interface, a class or a drizzle table for tasks (TASK_NAMES with one of
 * TASK_FIELDS), as `task fields <name>`, and each place that declares an operation of TASK_OPERATIONS or takes
 * one out of an object, as `operation <name>`.
 *
 * THE LIST (core-outward-write-gate.recorded.json). `allowed`: files that may hold the import, each
 * with a kind and a reason. `recorded`: files on main where core writes itself, each with the issue
 * that removes it. An import that is not listed fails; a listed import that is gone fails until its
 * entry is corrected. Against the base branch (lib/floor-base-guard.mjs, CORE_OUTWARD_WRITE_BASE,
 * else the pull request's base) a new `recorded` import fails; the record of a table, of task fields or of an
 * operation is no growth only when the base file holds it, whatever the base's list says. Text: core-outward-write-gate.md.
 *
 * WHERE IT RUNS. In the root vitest suite through scripts/audit/__tests__/core-outward-write-gate.test.mjs,
 * and with `node scripts/audit/core-outward-write-gate.mjs` (`--census` prints every import found).
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";

import { declarationReader } from "../../packages/extensions/check/src/conformance-rules.mjs";
import { compareFloorWithBase, readFileAtBase } from "./lib/floor-base-guard.mjs";

export const GATE = "core-outward-write";
export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const GATE_REL = "scripts/audit/core-outward-write-gate.mjs";
export const LIST_REL = "scripts/audit/core-outward-write-gate.recorded.json";
export const KINDS = Object.freeze(["agent call", "core function", "administrator", "account mail", "hands out a client", "reads only"]);
const TAG = `[${GATE}]`;
const SDK = "packages/sdk-extensions/src";

/** The functions of core that write to an outside system, or queue such a write, each with the file that declares it. */
export const WRITERS = Object.freeze({
  invokeConnectorInstanceTool: "src/lib/connector-instance-invoker.ts",
  callConnectorInstanceMcpTool: "src/lib/connector-instance-mcp-transport.ts",
  sendPlatformEmail: "src/lib/email-system.ts",
  sendEmailThroughSystem: "src/lib/email-system.ts",
  syncRunTriggerPmTask: "src/lib/pm-integration-providers.ts",
  deleteRunTriggerPmTask: "src/lib/pm-integration-providers.ts",
  pushSkillStoreToGitHub: "packages/skills/src/github.ts",
  deliverOutbound: "packages/webhooks/src/outbound.ts",
  googleApiFetch: "packages/google-oauth-connection/src/index.ts",
  deliverMentionWebhook: "src/lib/assistant-webhook.ts",
});

/** The connector contracts that can write: their types, their capability ids and the functions that hand out a client. */
export const CONTRACTS = Object.freeze({
  EmailConnector: `${SDK}/email-connector-contract.ts`,
  EMAIL_SEND_CAPABILITY: `${SDK}/host-connector-services-contract.ts`,
  resolveEmailSendProviders: "src/lib/email-send-providers.ts",
  findEmailSendProvider: "src/lib/email-send-providers.ts",
  EmailSystemProvider: `${SDK}/host-connector-services-contract.ts`,
  EMAIL_SYSTEM_CAPABILITY: `${SDK}/host-connector-services-contract.ts`,
  HostWordPressContentService: `${SDK}/host-connector-services-contract.ts`,
  HostLinkedInConnectionService: `${SDK}/host-connector-services-contract.ts`,
  LinkedInConnectionClient: "src/lib/connector-client-providers.ts",
  resolveLinkedInConnectionClient: "src/lib/connector-client-providers.ts",
  SocialMediaSystemProvider: `${SDK}/host-connector-services-contract.ts`,
  SOCIAL_MEDIA_SYSTEM_CAPABILITY: `${SDK}/host-connector-services-contract.ts`,
  resolveSocialMediaSystem: "src/lib/social-media-system-provider.ts",
  requireSocialMediaSystem: "src/lib/social-media-system-provider.ts",
  SocialMediaConnector: `${SDK}/social-media-connector-contract.ts`,
  SOCIAL_POST_CAPABILITY: `${SDK}/host-connector-services-contract.ts`,
  SourceRepositoryProvider: `${SDK}/source-repository-contract.ts`,
  defaultConnectorInstanceMcpClientFactory: "src/lib/connector-instance-mcp-transport.ts",
  CrmConnector: `${SDK}/crm-connector-contract.ts`,
  CRM_PROVIDER_CAPABILITY: `${SDK}/host-connector-services-contract.ts`,
  lookupCrmProvider: `${SDK}/crm-provider-registry-contract.ts`,
  listCrmProviders: `${SDK}/crm-provider-registry-contract.ts`,
  GitHubConnectionClient: "src/lib/connector-client-providers.ts",
  resolveGitHubConnectionClient: "src/lib/connector-client-providers.ts",
  requireGitHubConnectionClient: "src/lib/connector-client-providers.ts",
  getRepositoryClient: "packages/skills/src/github.ts",
  HostConnectorInstanceInvokerService: `${SDK}/connector-instance-invoker-contract.ts`,
  HostGoogleOAuthService: `${SDK}/host-connector-services-contract.ts`,
});
/**
 * The SDK's contracts of project tools and project templates (cinatra#8001): every export of these files,
 * and three names from elsewhere. Core sets up and runs no projects, so such an import is only ever
 * recorded, with the issue that removes it.
 */
export const PROJECT_FILES = Object.freeze(["pm-connector", "pm-provider-registry", "pm-work-store", "pm-work-store-registry", "project-template"].map((f) => `${SDK}/${f}-contract.ts`));
export const PROJECT_NAMES = Object.freeze({
  PM_PROVIDER_CAPABILITY: `${SDK}/host-connector-services-contract.ts`,
  PM_WORK_STORE_CAPABILITY: `${SDK}/host-connector-services-contract.ts`,
  readRunTriggerPmState: "src/lib/pm-integration-providers.ts",
});
/** The capability ids of the project tools. Written out in a file of core they count like a contract (cinatra#8001). */
export const PROJECT_IDS = Object.freeze(["pm-provider", "pm-work-store"]);
/** The tables core keeps for a connected project tool (cinatra#8001), by their name in the database. */
export const PROJECT_TABLES = Object.freeze(["agent_run_pm_links", "project_instances", "project_leases", "project_dispatch_attempts"]);
/** A type, an interface, a class or a drizzle table is one for tasks when it has one of TASK_NAMES and one of TASK_FIELDS; `due_date` is read as `dueDate`. */
export const TASK_NAMES = Object.freeze(["title", "name"]);
export const TASK_FIELDS = Object.freeze(["dueDate", "dueAt", "dueOn", "deadline", "startDate", "assignee", "assignees", "assigneeId", "assigneeIds", "dependsOn"]);
/** The operations on tasks of the SDK's contracts for project tools. */
export const TASK_OPERATIONS = Object.freeze(["createWorkItem", "updateWorkItem", "closeWorkItem", "getWorkItem", "getWorkItemByKey", "listWorkItems", "upsertTriggerTask", "readTriggerTask", "deleteTriggerTask"]);
/**
 * The members that change a connected site, of the client that manages its connection. Everything else on that
 * client, and the whole client of a Drupal site, changes only what core keeps about the connection. Both types
 * are named: the service core offers to connectors, and the client core itself asks for.
 */
const SITE_MEMBERS = Object.freeze(["webhookSubscriptions.register", "webhookSubscriptions.remove"]);
export const MEMBERS = Object.freeze({
  HostWordPressMcpService: { file: `${SDK}/host-connector-services-contract.ts`, members: SITE_MEMBERS },
  WordPressInstanceAdminClient: { file: "src/lib/connector-client-providers.ts", members: SITE_MEMBERS },
});
/** One entry for each time a name stands in a file: `<name>`, then `<name> #2`, and so on. */
function numbered(names) {
  const count = new Map();
  return names.map((name) => {
    count.set(name, (count.get(name) ?? 0) + 1);
    return count.get(name) === 1 ? name : `${name} #${count.get(name)}`;
  });
}
const isTaskPlace = (name) => /^(task fields|operation) /.test(name);
/** A place that is read from the file's own source, not from an import: the base's source says whether it is new. */
const isOwnPlace = (name) => name.startsWith("table ") || isTaskPlace(name);
const tableImports = (declared) => numbered(declared.filter((t) => PROJECT_TABLES.includes(t.name)).map((t) => `table ${t.name}`));
const camel = (name) => name.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
const stringText = (n) => (n && ts.isStringLiteralLike(n) ? n.text : undefined);
/** The name a declaration is written with: `a`, `"a"`, `["a"]` or `#a`. `[a]` with a variable is no name. */
const nameText = (n) => (!n ? undefined : ts.isIdentifier(n) ? n.text : ts.isPrivateIdentifier(n) ? n.text.slice(1) : stringText(ts.isComputedPropertyName(n) ? n.expression : n));
const DRIZZLE = "drizzle-orm/pg-core";
/**
 * The tables a file declares through drizzle, `{ name, columns }`: a call of `pgTable`, or of `table` on
 * `pgSchema(...)` or on a `const` that holds it, with the name written out. What `pgTable`, `pgSchema` and
 * the `const` stand for is read in the scope of the call, so the same name elsewhere in the file changes nothing.
 */
function tablesOf({ file, text }) {
  if (/\.d\.ts$/.test(file) || !text.includes(DRIZZLE)) return [];
  const sf = ts.createSourceFile(`/${file}`, text, ts.ScriptTarget.ESNext, true);
  if (sf.parseDiagnostics?.length) throw new Error(`${file} does not parse (${ts.flattenDiagnosticMessageText(sf.parseDiagnostics[0].messageText, " ")})`);
  const declarationOf = declarationReader(ts, sf);
  const isImported = (n, name) => {
    const d = ts.isIdentifier(n) ? declarationOf(n) : undefined;
    return Boolean(d && ts.isImportSpecifier(d)) && d.parent.parent.parent.moduleSpecifier.text === DRIZZLE && (d.propertyName ?? d.name).text === name;
  };
  const isSchemaCall = (n) => {
    const call = n && ts.skipOuterExpressions(n);
    return Boolean(call && ts.isCallExpression(call)) && isImported(call.expression, "pgSchema");
  };
  const isSchema = (n) => {
    const d = ts.isIdentifier(n) ? declarationOf(n) : undefined;
    return isSchemaCall(n) || Boolean(d && ts.isVariableDeclaration(d) && ts.isIdentifier(d.name) && d.parent.flags & ts.NodeFlags.Const && isSchemaCall(d.initializer));
  };
  const tables = [];
  walk(sf, (n) => {
    const name = ts.isCallExpression(n) ? stringText(n.arguments[0]) : undefined;
    if (name === undefined) return;
    const to = n.expression;
    if (isImported(to, "pgTable") || (ts.isPropertyAccessExpression(to) && to.name.text === "table" && isSchema(to.expression))) tables.push({ name, columns: n.arguments[1] });
  });
  return tables;
}
/** True for a type that says a member is not there: `never`, `undefined` or `null` alone. */
const isAbsent = (t) => [ts.SyntaxKind.NeverKeyword, ts.SyntaxKind.UndefinedKeyword].includes(t.kind) || (ts.isLiteralTypeNode(t) && t.literal.kind === ts.SyntaxKind.NullKeyword);
/** True for a member that can hold a value of the object: no method, nothing `static`, nothing that is never there. */
const isField = (m) => !ts.isMethodDeclaration(m) && !ts.isMethodSignature(m) && !m.modifiers?.some((x) => x.kind === ts.SyntaxKind.StaticKeyword) && !(m.type && isAbsent(m.type));
/** The fields of a type or a class, with those its constructor declares (`constructor(readonly a: string)`). */
const fieldsOf = (n) => n.members.flatMap((m) => [m, ...(ts.isConstructorDeclaration(m) ? m.parameters.filter((p) => ts.isParameterPropertyDeclaration(p, m)) : [])]).filter(isField);
const forTasks = (names) => TASK_NAMES.some((n) => names.includes(n)) && TASK_FIELDS.some((n) => names.includes(n));
/** The name of the closest declaration around a type. */
function nameAround(n) {
  for (let up = n; up; up = up.parent) if (!ts.isPropertyAccessExpression(up) && nameText(up.name)) return nameText(up.name);
  return "without a name";
}
/** The columns of a drizzle table: each key, and the database name its column is given (`text("due_date")`). */
function columnNames(columns) {
  let body = columns;
  if (body && ts.isArrowFunction(body)) body = ts.isBlock(body.body) ? body.body.statements.find(ts.isReturnStatement)?.expression : body.body;
  while (body && ts.isParenthesizedExpression(body)) body = body.expression;
  if (!body || !ts.isObjectLiteralExpression(body)) return [];
  return body.properties.flatMap((p) => {
    let call = p.initializer; // `text("a").notNull()`: the innermost call makes the column
    while (call && ts.isCallExpression(call) && ts.isPropertyAccessExpression(call.expression) && ts.isCallExpression(call.expression.expression)) call = call.expression.expression;
    return [nameText(p.name), call && ts.isCallExpression(call) ? stringText(call.arguments[0]) : undefined].filter(Boolean).map(camel);
  });
}
const DECLARES = [ts.isFunctionDeclaration, ts.isFunctionExpression, ts.isMethodDeclaration, ts.isMethodSignature, ts.isPropertyDeclaration, ts.isPropertySignature, ts.isPropertyAssignment, ts.isShorthandPropertyAssignment, ts.isGetAccessorDeclaration, ts.isSetAccessorDeclaration, ts.isPropertyAccessExpression];
/** The operation a node declares or takes out of an object. A variable is not read, whatever it holds. */
function operationAt(n) {
  const name = DECLARES.some((is) => is(n)) || ts.isParameterPropertyDeclaration(n, n.parent) ? nameText(n.name)
    : ts.isElementAccessExpression(n) ? stringText(n.argumentExpression)
    : ts.isBindingElement(n) && ts.isObjectBindingPattern(n.parent) && !n.dotDotDotToken && !inSignatureOnly(n) ? nameInPattern(n) : undefined;
  return TASK_OPERATIONS.includes(name) ? name : undefined;
}
/** Tells of a member whether it holds a function, however its type is written. A getter or a setter counts as what it is, a field. */
const functionReader = (checker) => (m) => !ts.isAccessor(m) && checker.getNonNullableType(checker.getTypeAtLocation(m)).getCallSignatures().length > 0;
/**
 * What a file has of its own for the tasks of a project tool: `task fields <name>`, `operation <name>` (cinatra#8001).
 * `sf` is the file as the program holds it, and `holdsFunction` reads its members.
 */
function taskPlaces({ sf, holdsFunction }, tables) {
  const places = tables.filter((t) => forTasks(columnNames(t.columns))).map((t) => `task fields ${t.name}`);
  walk(sf, (n) => {
    if (ts.isTypeLiteralNode(n) || ts.isInterfaceDeclaration(n) || ts.isClassLike(n)) {
      const isTask = (fields) => forTasks(fields.map((m) => camel(nameText(m.name) ?? "")));
      const fields = fieldsOf(n);
      if (isTask(fields) && isTask(fields.filter((m) => !holdsFunction(m)))) places.push(`task fields ${nameAround(n)}`);
    }
    const operation = operationAt(n);
    if (operation) places.push(`operation ${operation}`);
  });
  return numbered(places);
}
/** Every place of a file's own source that counts: its tables of a project tool, then what it has for tasks. */
function ownPlaces(source) {
  const tables = tablesOf(source);
  return [...tableImports(tables), ...taskPlaces(source, tables)];
}
const NAMED = { ...CONTRACTS, ...PROJECT_NAMES, ...WRITERS };

const walk = (node, visit) => { visit(node); ts.forEachChild(node, (c) => walk(c, visit)); };

const inCore = (rel) => /^(src|packages)\//.test(rel) && !rel.includes("node_modules/");
/** Core source: every tracked `.ts`, `.tsx` and `.d.ts` file under src/ and packages/ that is no test. */
export const isCoreFile = (rel) =>
  inCore(rel) && /\.tsx?$/.test(rel) && !/(^|\/)(__tests__|tests|__fixtures__|fixtures|e2e)\//.test(rel) && !/\.(test|spec)\.tsx?$/.test(rel);

/** The written-out name under which a pattern takes a property: `{ b }`, `{ "b": c }` or `{ ["b"]: c }`. */
const nameInPattern = ({ propertyName, name }) => {
  const at = propertyName ?? name;
  if (!ts.isComputedPropertyName(at)) return at.text;
  return ts.isStringLiteralLike(at.expression) ? at.expression.text : undefined;
};

/** True in a parameter of a function type, or of a declaration without a body: nothing runs there. */
const inSignatureOnly = (n) => {
  const parameter = ts.findAncestor(n, ts.isParameter);
  return parameter !== undefined && !parameter.parent.body;
};

/** The outermost of `await x`, `(x)` and `x as T` around an expression. */
const around = (n) => (ts.isAwaitExpression(n.parent) || ts.isParenthesizedExpression(n.parent) || ts.isAsExpression(n.parent) ? around(n.parent) : n);

/** What a value is put into: `const <here> = value`, or `<here> = value`. */
const bound = (value) => {
  const to = value.parent;
  if (ts.isVariableDeclaration(to) && to.initializer === value) return to.name;
  return ts.isBinaryExpression(to) && to.operatorToken.kind === ts.SyntaxKind.EqualsToken && to.right === value ? to.left : null;
};

/** What a module loaded by `import("m")` or `require("m")` is bound to: `const <here> = await import("m")`, `import("m").then((<here>) => ...)`, or its place in `const [<here>] = await Promise.all([import("m")])`. */
function boundTo(call) {
  const up = call.parent;
  if (ts.isPropertyAccessExpression(up) && up.name.text === "then" && ts.isCallExpression(up.parent)) {
    const next = up.parent.arguments[0];
    return next && (ts.isArrowFunction(next) || ts.isFunctionExpression(next)) ? next.parameters[0]?.name : null;
  }
  if (ts.isArrayLiteralExpression(up) && ts.isCallExpression(up.parent) && up.parent.expression.getText() === "Promise.all") {
    const all = bound(around(up.parent));
    const place = all && ts.isArrayBindingPattern(all) ? all.elements[up.elements.indexOf(call)] : null;
    return place && ts.isBindingElement(place) && !place.dotDotDotToken ? place.name : null;
  }
  return bound(around(call));
}

/** The names a file takes from a module it loads, `{ a, b: c }` or `(await import("m")).a`, or null when it takes the module as a whole. */
function namesTaken(call) {
  const at = around(call);
  let loaded = call.expression.kind !== ts.SyntaxKind.ImportKeyword;
  for (let n = call; n !== at; n = n.parent) loaded ||= ts.isAwaitExpression(n.parent);
  if (loaded && ts.isPropertyAccessExpression(at.parent)) return [at.parent.name.text];
  const to = boundTo(call);
  if (!to || !(ts.isObjectBindingPattern(to) || ts.isObjectLiteralExpression(to))) return null;
  const names = (to.elements ?? to.properties).map((e) => (e.dotDotDotToken || ts.isSpreadAssignment(e) ? null : (e.propertyName ?? e.name).text));
  return names.every((n) => typeof n === "string") ? names : null;
}

/** Core as TypeScript reads it: each import leads to the file it means, by the paths of tsconfig.json and the installed workspace packages. Only core's own files are followed. */
function readCore(repoRoot) {
  const out = execFileSync("git", ["ls-files", "-z", "--", "src", "packages"], { cwd: repoRoot, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  const files = out.split("\0").filter((f) => f && isCoreFile(f)).sort();
  // A file that git tracks and the checkout does not hold cannot be judged: a partial checkout must not pass.
  const missing = files.filter((f) => !existsSync(join(repoRoot, f)));
  if (missing.length) throw new Error(`tracked source files are missing from the working tree: ${missing.join(", ")}`);
  const config = ts.readConfigFile(join(repoRoot, "tsconfig.json"), ts.sys.readFile);
  if (config.error) throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, " "));
  const aliases = config.config.compilerOptions?.paths ?? {};
  const paths = Object.fromEntries(Object.entries(aliases).map(([k, to]) => [k, to.map((f) => join(repoRoot, f))]));
  const options = { noEmit: true, target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, lib: ["lib.esnext.d.ts"], jsx: ts.JsxEmit.Preserve, types: [], paths };
  const host = ts.createCompilerHost(options, true);
  const root = realpathSync(repoRoot);
  const cache = ts.createModuleResolutionCache(repoRoot, (f) => f, options);
  const lead = (text, from) => {
    const to = /^(\.|@\/|@cinatra-ai\/)/.test(text) ? ts.resolveModuleName(text, from, options, host, cache).resolvedModule : undefined;
    return to && [repoRoot, root].some((r) => inCore(relative(r, to.resolvedFileName))) ? to : undefined;
  };
  host.resolveModuleNameLiterals = (literals, from) => literals.map(({ text }) => ({ resolvedModule: lead(text, from) }));
  const program = ts.createProgram(files.map((f) => join(repoRoot, f)), options, host);
  return { files, program, checker: program.getTypeChecker(), resolve: (text, from) => lead(text, from)?.resolvedFileName ?? "", source: (rel) => program.getSourceFile(join(repoRoot, rel)) };
}

/** Every watched import and every use of a watched member in core: `<file> <name>`. */
export function scan(repoRoot = REPO_ROOT) {
  const { files, checker, program, source, resolve } = readCore(repoRoot);
  const declared = (s) => (s && s.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(s) : s);
  const moduleOf = (literal, rel) => (literal && ts.isStringLiteralLike(literal) ? checker.getSymbolAtLocation(program.getSourceFile(resolve(literal.text, join(repoRoot, rel))) ?? literal) : undefined);
  const fileOf = (module) => relative(repoRoot, module.declarations[0].getSourceFile().fileName);
  const moduleExports = (module) => (module ? checker.getExportsOfModule(module) : []);
  const exported = (module, name) => moduleExports(module).find((s) => s.name === name);

  // The declaration behind each watched name. A name that is gone fails: the check could not judge.
  const watched = new Map();
  for (const [name, rel] of Object.entries(NAMED)) {
    const sf = source(rel);
    const symbol = declared(sf && exported(checker.getSymbolAtLocation(sf), name));
    if (!symbol?.declarations?.some((d) => d.getSourceFile() === sf)) throw new Error(`${rel} no longer declares \`${name}\`; correct the sets in ${GATE_REL}`);
    watched.set(symbol, name);
  }
  const project = new Set(Object.keys(PROJECT_NAMES));
  for (const rel of PROJECT_FILES) {
    const symbols = source(rel) ? moduleExports(checker.getSymbolAtLocation(source(rel))) : [];
    if (!symbols.length) throw new Error(`${rel} no longer declares a contract; correct PROJECT_FILES in ${GATE_REL}`);
    for (const s of symbols) { watched.set(declared(s), s.name); project.add(s.name); }
  }

  // The declaration behind each watched member. The name alone says nothing: many objects have a `register`.
  const memberAt = new Map();
  for (const [type, { file, members }] of Object.entries(MEMBERS)) {
    const symbol = declared(source(file) && exported(checker.getSymbolAtLocation(source(file)), type));
    for (const member of members) {
      let at = symbol && checker.getDeclaredTypeOfSymbol(symbol);
      let property;
      for (const part of member.split(".")) {
        property = at && checker.getPropertyOfType(at, part);
        at = property && checker.getTypeOfSymbol(property);
      }
      if (!property?.declarations?.length) throw new Error(`${file} no longer declares \`${type}.${member}\`; correct MEMBERS in ${GATE_REL}`);
      for (const d of property.declarations) memberAt.set(d, member);
    }
  }
  const memberNames = new Set([...memberAt.values()].map((member) => member.split(".").pop()));
  // An object that may be absent has the member too.
  const propertyOf = (node, name) => checker.getPropertyOfType(checker.getNonNullableType(checker.getTypeAtLocation(node)), name);
  /** The property that `a.b`, `a["b"]`, `const { b } = a` or `const { ["b"]: c } = a` takes out of its object, when a watched member has that name. */
  const propertyTaken = (n) => {
    if (ts.isPropertyAccessExpression(n)) return memberNames.has(n.name.text) ? checker.getSymbolAtLocation(n.name) : undefined;
    if (ts.isElementAccessExpression(n)) return ts.isStringLiteralLike(n.argumentExpression) && memberNames.has(n.argumentExpression.text) ? propertyOf(n.expression, n.argumentExpression.text) : undefined;
    if (!ts.isBindingElement(n) || !ts.isObjectBindingPattern(n.parent) || n.dotDotDotToken) return undefined;
    const name = nameInPattern(n);
    return memberNames.has(name) && !inSignatureOnly(n) ? propertyOf(n.parent, name) : undefined;
  };

  const isContract = (name) => !Object.hasOwn(WRITERS, name);
  /** The watched name behind a symbol. A writer that was passed on as a type anywhere on its way cannot be called: it does not count. */
  const nameOf = (symbol) => {
    const name = watched.get(declared(symbol));
    return name && (isContract(name) || !(symbol.flags & ts.SymbolFlags.Alias) || !checker.getTypeOnlyAliasDeclaration(symbol)) ? name : undefined;
  };
  /** The watched names a module declares itself. What it passes on from another file is not followed. */
  const holds = (module) => moduleExports(module).filter((s) => declared(s).declarations?.some((d) => d.getSourceFile() === module.declarations[0].getSourceFile())).map(nameOf).filter(Boolean);

  const imports = [];
  const read = files.filter((f) => !f.startsWith(`${dirname(SDK)}/`));
  for (const rel of read) {
    const sf = source(rel);
    const found = new Set();
    const members = [];
    const take = (symbol, typeOnly) => {
      const name = symbol && nameOf(symbol);
      if (name && NAMED[name] !== rel && !(typeOnly && !isContract(name))) found.add(name);
    };
    /** A module taken as a whole counts by itself, whatever the file then does with it. */
    const takeWhole = (literal, typeOnly) => {
      const module = moduleOf(literal, rel);
      const held = holds(module).filter((name) => !typeOnly || isContract(name));
      if (!held.length) return;
      const whole = `* from ${fileOf(module)}`;
      found.add(whole);
      if (held.some((name) => project.has(name))) project.add(whole);
    };
    walk(sf, (n) => {
      const member = propertyTaken(n)?.declarations?.map((d) => memberAt.get(d)).find(Boolean);
      if (member) members.push(member);
      if (ts.isImportSpecifier(n) || ts.isExportSpecifier(n)) take(checker.getSymbolAtLocation(n.name), false);
      else if (ts.isImportClause(n) && n.name) take(checker.getSymbolAtLocation(n.name), false);
      else if (ts.isNamespaceImport(n)) takeWhole(n.parent.parent.moduleSpecifier, n.parent.isTypeOnly);
      else if (ts.isExportDeclaration(n) && n.moduleSpecifier && !n.exportClause) for (const name of holds(moduleOf(n.moduleSpecifier, rel))) { if (!n.isTypeOnly || isContract(name)) found.add(name); }
      else if (ts.isExportDeclaration(n) && n.moduleSpecifier && ts.isNamespaceExport(n.exportClause)) takeWhole(n.moduleSpecifier, n.isTypeOnly);
      else if (ts.isExternalModuleReference(n)) takeWhole(n.expression, n.parent.isTypeOnly);
      else if (ts.isImportTypeNode(n) && ts.isLiteralTypeNode(n.argument)) {
        let first = n.qualifier; // `import("m").A.B` takes A
        while (first && ts.isQualifiedName(first)) first = first.left;
        if (first) take(exported(moduleOf(n.argument.literal, rel), first.text), true);
        else takeWhole(n.argument.literal, true);
      } else if (ts.isCallExpression(n) && (n.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(n.expression) && n.expression.text === "require"))) {
        const names = namesTaken(n);
        if (names) for (const name of names) take(exported(moduleOf(n.arguments[0], rel), name), false);
        else takeWhole(n.arguments[0], false);
      } else if (ts.isStringLiteralLike(n) && PROJECT_IDS.includes(n.text)) {
        found.add(`"${n.text}"`);
        project.add(`"${n.text}"`);
      }
    });
    imports.push(...[...found, ...numbered(members)].sort().map((name) => `${rel} ${name}`));
  }
  const holdsFunction = functionReader(checker);
  for (const file of read) {
    for (const name of ownPlaces({ file, text: source(file).text, sf: source(file), holdsFunction })) {
      project.add(name);
      imports.push(`${file} ${name}`);
    }
  }
  return { filesRead: read.length, imports, project };
}

const isText = (v) => typeof v === "string" && v.trim() !== "";
export const keysOf = (entries) => entries.flatMap((e) => e.imports.map((name) => `${e.file} ${name}`));

export function listProblems(list) {
  if (!Array.isArray(list?.allowed) || !Array.isArray(list?.recorded)) return ["the file needs the arrays `allowed` and `recorded`"];
  const out = [];
  for (const part of ["allowed", "recorded"]) {
    list[part].forEach((e, i) => {
      if (!isText(e?.file) || !Array.isArray(e.imports) || !e.imports.length || !e.imports.every(isText)) out.push(`${part}[${i}] needs file and imports`);
      if (part === "recorded" && !/^cinatra#[1-9]\d*$/.test(e?.issue ?? "")) out.push(`${part}[${i}] names no issue (cinatra#<n>)`);
      if (part === "allowed" && (!KINDS.includes(e?.kind) || !isText(e?.reason))) out.push(`${part}[${i}] needs a kind (${KINDS.join(", ")}) and a reason`);
    });
  }
  if (out.length) return out;
  const keys = keysOf([...list.allowed, ...list.recorded]);
  return [...new Set(keys.filter((k, i) => keys.indexOf(k) !== i))].map((k) => `${k} is listed twice`);
}

/** The recorded imports the base does not hold. */
export function recordedGrowth(base, head) {
  const have = new Set(keysOf(base?.recorded ?? []));
  return keysOf(head?.recorded ?? []).filter((k) => !have.has(k)).sort();
}

/** One file by itself, for the base: there the other files are not at hand, so a function type of another file is not known as one. */
function readAlone(file, text) {
  const sf = ts.createSourceFile(`/${file}`, text, ts.ScriptTarget.ESNext, true);
  const host = { ...ts.createCompilerHost({}), getSourceFile: (name) => (name === sf.fileName ? sf : undefined), fileExists: (name) => name === sf.fileName, readFile: () => undefined };
  return { sf, holdsFunction: functionReader(ts.createProgram([sf.fileName], { noLib: true, noResolve: true, types: [] }, host).getTypeChecker()) };
}

/** The base's list, with the places of a file's own taken from the base's source, not from the list. */
function withBasePlaces(base, head, repoRoot, ref) {
  const listed = (base?.recorded ?? []).map((e) => ({ ...e, imports: e.imports.filter((i) => !isOwnPlace(i)) }));
  const held = head.recorded.filter((e) => e.imports.some(isOwnPlace)).map(({ file }) => {
    const read = readFileAtBase(repoRoot, ref, file);
    return { file, imports: read.ok ? ownPlaces({ file, text: read.text, ...readAlone(file, read.text) }) : [] };
  });
  return { ...base, recorded: [...listed, ...held] };
}

/** Run the check. Returns `{ ok, lines }`; a failure starts with `[core-outward-write] FAIL`. */
export function runCheck({ repoRoot = REPO_ROOT, env = process.env } = {}) {
  const lines = [];
  const fail = (title, items) => { if (items.length) lines.push(`${TAG} FAIL — ${title}:`, ...items.map((i) => `  ${i}`)); };
  let list;
  let found;
  try {
    list = JSON.parse(readFileSync(join(repoRoot, LIST_REL), "utf8"));
    fail(`${LIST_REL} is not well formed`, listProblems(list));
    if (lines.length) return { ok: false, lines };
    found = scan(repoRoot);
  } catch (e) {
    return { ok: false, lines: [`${TAG} FAIL — the check cannot read what it needs: ${e?.message ?? e}`] };
  }

  const guard = compareFloorWithBase({ gate: GATE, envVar: "CORE_OUTWARD_WRITE_BASE", floorPath: LIST_REL, headFloor: list, parse: (t, { ref }) => withBasePlaces(JSON.parse(t), list, repoRoot, ref), grown: recordedGrowth, repoRoot, env });
  let guardOk = guard.ok;
  if (!guard.ok && guard.status === "unreadable" && guard.ref) {
    const notOnBase = (path) => { const r = readFileAtBase(repoRoot, guard.ref, path); return !r.ok && r.reason.includes("is not on the base"); };
    guardOk = notOnBase(GATE_REL) && notOnBase(LIST_REL);
  }
  if (guard.ok || !guardOk) lines.push(...guard.lines);
  else lines.push(`${TAG} the base "${guard.ref}" does not hold this check yet (the change that introduces it); the list is not compared on this run.`);

  fail("a contract of a project tool can only be recorded, with the issue that removes it (cinatra#8001)", keysOf(list.allowed).filter((k) => found.project.has(k.slice(k.indexOf(" ") + 1))));
  const listed = new Set(keysOf([...list.allowed, ...list.recorded]));
  const held = new Set(found.imports);
  const unlisted = found.imports.filter((k) => !listed.has(k));
  const nameOf = (k) => k.slice(k.indexOf(" ") + 1);
  const isTable = (k) => isOwnPlace(nameOf(k)) && !isTaskPlace(nameOf(k));
  fail("core declares a table of a project tool that is not on the list. A project tool keeps its own projects and tasks, and an agent works with them (cinatra#8001)", unlisted.filter(isTable).map((k) => `+ ${k}`));
  fail(`core declares a type, a table or an operation for tasks that is not on the list (${TASK_NAMES.join(" or ")}, together with a planning field: ${TASK_FIELDS.join(", ")}; or an operation of a project tool). A project tool keeps its own projects and tasks, and an agent works with them. If the type has nothing to do with a project tool, name it to the maintainers: the list of fields is then made narrower (cinatra#8001)`, unlisted.filter((k) => isTaskPlace(nameOf(k))).map((k) => `+ ${k}`));
  fail("a file of core takes what writes to an outside system and is not on the list. An agent does this: a step of its flow calls the tool of the connector, and core carries that call", unlisted.filter((k) => !isOwnPlace(nameOf(k))).map((k) => `+ ${k}`));
  fail(`a listed import is gone (correct its entry in ${LIST_REL})`, [...listed].filter((k) => !held.has(k)).map((k) => `- ${k}`));
  const ok = guardOk && !lines.some((l) => l.startsWith(`${TAG} FAIL`));
  lines.push(`${TAG} ${ok ? "OK" : "FAILED"} — files read ${found.filesRead}, files with a watched import ${new Set(found.imports.map((k) => k.split(" ")[0])).size}; allowed ${list.allowed.length}, recorded ${list.recorded.length}. See scripts/audit/core-outward-write-gate.md (cinatra#7962).`);
  return { ok, lines };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  if (process.argv.includes("--census")) console.log(scan().imports.join("\n"));
  else {
    const r = runCheck();
    for (const l of r.lines) (r.ok ? console.log : console.error)(l);
    process.exit(r.ok ? 0 : 1);
  }
}
