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
 * (cinatra#8001). So does a table for tasks (TASK_NAMES with one of
 * TASK_FIELDS), as `task table <name>`. Both are read from drizzle and from the `CREATE TABLE` texts of a
 * `.ts` or `.tsx` file. So does each place that declares an operation of TASK_OPERATIONS or takes
 * one out of an object, as `operation <name>`. A type for tasks fails too, as `type <name>`, with a name or without one,
 * and so does a zod schema that lists such fields, as `schema in line <n>`; neither can be listed.
 *
 * THE LIST (core-outward-write-gate.recorded.json). `allowed`: files that may hold the import, each
 * with a kind and a reason. `recorded`: files on main where core writes itself, each with the issue
 * that removes it. An import that is not listed fails; a listed import that is gone fails until its
 * entry is corrected. Against the base branch (lib/floor-base-guard.mjs, CORE_OUTWARD_WRITE_BASE,
 * else the pull request's base) a new `recorded` import fails; the record of a table or of an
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
  syncRunTriggerPmTask: "src/lib/pm-integration-providers.ts",
  deleteRunTriggerPmTask: "src/lib/pm-integration-providers.ts",
  pushSkillStoreToGitHub: "packages/skills/src/github.ts",
  googleApiFetch: "packages/google-oauth-connection/src/index.ts",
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
/** A table or a type is one for tasks when it has one of TASK_NAMES and one of TASK_FIELDS; `due_date` is read as `dueDate`. */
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
const isTaskPlace = (name) => /^(task table|operation) /.test(name);
/** A place that is read from the file's own source, not from an import: the base's source says whether it is new. */
const isOwnPlace = (name) => name.startsWith("table ") || isTaskPlace(name);
const tableImports = (declared) => numbered(declared.filter((t) => PROJECT_TABLES.includes(t.name)).map((t) => `table ${t.name}`));
/** A column's name without its spelling: `due_date`, `dueDate` and `duedate`, as SQL reads an unquoted `dueDate`, are one. */
const plain = (name) => name.replaceAll("_", "").toLowerCase();
const stringText = (n) => (n && ts.isStringLiteralLike(n) ? n.text : undefined);
/** The name a declaration is written with: `a`, `"a"`, `["a"]` or `#a`. `[a]` with a variable is no name. */
const nameText = (n) => (!n ? undefined : ts.isIdentifier(n) ? n.text : ts.isPrivateIdentifier(n) ? n.text.slice(1) : stringText(ts.isComputedPropertyName(n) ? n.expression : n));
function parsed(file, text) {
  const sf = ts.createSourceFile(`/${file}`, text, ts.ScriptTarget.ESNext, true);
  if (sf.parseDiagnostics?.length) throw new Error(`${file} does not parse (${ts.flattenDiagnosticMessageText(sf.parseDiagnostics[0].messageText, " ")})`);
  return sf;
}
/** The value a `const` of the file is declared with, or undefined. */
const constValue = (d) => (d && ts.isVariableDeclaration(d) && ts.isIdentifier(d.name) && d.initializer && d.parent.flags & ts.NodeFlags.Const ? ts.skipOuterExpressions(d.initializer) : undefined);
const DRIZZLE = "drizzle-orm/pg-core";
/**
 * The tables a file declares through drizzle, `{ name, columns }`: a call of `pgTable`, or of `table` on
 * `pgSchema(...)` or on a `const` that holds it, with the name written out. What `pgTable`, `pgSchema` and
 * the `const` stand for is read in the scope of the call, so the same name elsewhere in the file changes nothing.
 * A `.d.ts` file only declares and runs nothing, so it has no table.
 */
function tablesOf({ file, text }) {
  if (/\.d\.ts$/.test(file) || !text.includes(DRIZZLE)) return [];
  const sf = parsed(file, text);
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
    return isSchemaCall(n) || (ts.isIdentifier(n) && isSchemaCall(constValue(declarationOf(n))));
  };
  const tables = [];
  walk(sf, (n) => {
    const name = ts.isCallExpression(n) && n.arguments.length ? stringText(ts.skipOuterExpressions(n.arguments[0])) : undefined;
    if (name === undefined) return;
    const to = n.expression;
    if (isImported(to, "pgTable") || (ts.isPropertyAccessExpression(to) && to.name.text === "table" && isSchema(to.expression))) tables.push({ name, columns: columnNames(n.arguments[1]) });
  });
  return tables;
}
// A value put into a template stands in the SQL text as one character of its own, which is read as part of a name.
const HOLE = 0xf0000;
/** The words of an SQL text: a comment to the end of the line, the start of a block comment, a text in quotes, a name in quotes, a name, or any other character. */
const SQL_WORDS = /--[^\n]*|\/\*|\be'(?:[^'\\]|\\.|'')*'|'(?:[^']|'')*'|"((?:[^"]|"")*)"|([\p{L}_\u{F0000}-\u{FFFFD}][\p{L}\d_$\u{F0000}-\u{FFFFD}]*)|\S/giu;
/** Where the block comment that starts at `at` ends. In PostgreSQL one block comment can hold another. */
function blockCommentEnd(sql, at) {
  const edge = /\/\*|\*\//g;
  edge.lastIndex = at;
  let depth = 0;
  for (let m; (m = edge.exec(sql)); ) {
    depth += m[0] === "/*" ? 1 : -1;
    if (depth === 0) return edge.lastIndex;
  }
  return sql.length;
}
/** The tables an SQL text makes, `{ name, columns }`: each `CREATE TABLE <name> (...)`, with the first name of each part in the brackets. */
function sqlTables(sql) {
  const words = [];
  const next = new RegExp(SQL_WORDS);
  for (let m; (m = next.exec(sql)); ) {
    const [all, quoted, bare] = m;
    if (all === "/*") next.lastIndex = blockCommentEnd(sql, m.index);
    else if (quoted !== undefined) words.push({ name: quoted.replaceAll('""', '"') });
    else if (bare !== undefined) words.push({ name: bare.toLowerCase(), key: bare.toLowerCase() }); // an unquoted name has no capitals
    else if (all.length === 1) words.push({ mark: all }); // a comment and a text in quotes are left out
  }
  const tables = [];
  for (let i = 0; i < words.length; i++) {
    if (words[i].key !== "create") continue;
    let at = i + 1;
    while (["global", "local", "temp", "temporary", "unlogged"].includes(words[at]?.key)) at++;
    if (words[at++]?.key !== "table") continue;
    if (["if", "not", "exists"].every((key, k) => words[at + k]?.key === key)) at += 3;
    while (words[at + 1]?.mark === ".") at += 2; // the schema
    const name = words[at]?.name;
    if (name === undefined || words[at + 1]?.mark !== "(") continue;
    const columns = [];
    let depth = 0;
    for (at += 1; at < words.length; at++) {
      const { mark } = words[at];
      if (mark === "(") depth++;
      if (mark === ")" && --depth === 0) break;
      if (depth === 1 && (mark === "(" || mark === ",") && words[at + 1]?.name) columns.push(words[at + 1].name);
    }
    tables.push({ name, columns });
  }
  return tables;
}
/**
 * The tables a file makes by SQL text, `{ name, columns }`: each text and each template that holds a
 * `CREATE TABLE`. A `const` of the file with a written-out text that is put into a template is read as that
 * text; any other value stands as `${...}`, as the file writes it. A `.d.ts` file has no table here either.
 */
function textTablesOf({ file, text }) {
  if (/\.d\.ts$/.test(file) || !/create/i.test(text) || !/table/i.test(text)) return [];
  const sf = parsed(file, text);
  let declarationOf;
  const tables = [];
  walk(sf, (n) => {
    const whole = stringText(n);
    if (whole === undefined && !ts.isTemplateExpression(n)) return;
    const parts = whole === undefined ? n.templateSpans : [];
    const written = whole ?? n.head.text + parts.map((p) => p.literal.text).join(" ");
    if (!/create/i.test(written) || !/table/i.test(written)) return;
    const put = (value, i) => {
      const held = ts.isIdentifier(value) ? stringText(constValue((declarationOf ??= declarationReader(ts, sf))(value))) : undefined;
      return held ?? String.fromCodePoint(HOLE + i);
    };
    const sql = whole ?? n.head.text + parts.map((p, i) => put(p.expression, i) + p.literal.text).join("");
    const shown = (name) => name.replace(/[\u{F0000}-\u{FFFFD}]/gu, (c) => `\${${parts[c.codePointAt(0) - HOLE].expression.getText(sf)}}`);
    tables.push(...sqlTables(sql).map((t) => ({ ...t, name: shown(t.name) })));
  });
  return tables;
}
const TASK_WORDS = new Set([...TASK_NAMES, ...TASK_FIELDS].map(plain));
const forTasks = (columns) => [TASK_NAMES, TASK_FIELDS].every((names) => names.some((n) => columns.some((c) => plain(c) === plain(n))));
/** The columns of a drizzle table: each key, and the database name its column is given (`text("due_date")`). */
function columnNames(columns) {
  let body = columns && ts.skipOuterExpressions(columns); // brackets, `as` and `satisfies`
  if (body && (ts.isArrowFunction(body) || ts.isFunctionExpression(body))) {
    const given = ts.isBlock(body.body) ? body.body.statements.find(ts.isReturnStatement)?.expression : body.body;
    body = given && ts.skipOuterExpressions(given);
  }
  if (!body || !ts.isObjectLiteralExpression(body)) return [];
  return body.properties.flatMap((p) => {
    let call = p.initializer; // `text("a").notNull()`: the innermost call makes the column
    while (call && ts.isCallExpression(call) && ts.isPropertyAccessExpression(call.expression) && ts.isCallExpression(call.expression.expression)) call = call.expression.expression;
    return [nameText(p.name), call && ts.isCallExpression(call) ? stringText(call.arguments[0]) : undefined].filter(Boolean);
  });
}
const DECLARES = [ts.isFunctionDeclaration, ts.isFunctionExpression, ts.isMethodDeclaration, ts.isMethodSignature, ts.isPropertyDeclaration, ts.isPropertySignature, ts.isPropertyAssignment, ts.isShorthandPropertyAssignment, ts.isGetAccessorDeclaration, ts.isSetAccessorDeclaration, ts.isPropertyAccessExpression];
const EITHER = [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken];
const ASSIGNS = [ts.SyntaxKind.EqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken, ts.SyntaxKind.BarBarEqualsToken, ts.SyntaxKind.AmpersandAmpersandEqualsToken];
const LAST = [...EITHER, ...ASSIGNS, ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.CommaToken];
/** Whether a value can be a function that is written in it: the value itself, or a side of a fallback or a choice. */
const isFunction = (n) => {
  const value = ts.skipOuterExpressions(n);
  if (ts.isConditionalExpression(value)) return isFunction(value.whenTrue) || isFunction(value.whenFalse);
  if (!ts.isBinaryExpression(value)) return ts.isArrowFunction(value) || ts.isFunctionExpression(value);
  const operator = value.operatorToken.kind;
  return (LAST.includes(operator) && isFunction(value.right)) || (EITHER.includes(operator) && isFunction(value.left));
};
/** The variable that a node gives a function, where it is declared or later. */
const givenFunction = (n) => {
  if (ts.isVariableDeclaration(n)) return n.initializer && isFunction(n.initializer) ? n.name : undefined;
  const gives = ts.isBinaryExpression(n) && ASSIGNS.includes(n.operatorToken.kind) && isFunction(n.right);
  return gives ? ts.skipOuterExpressions(n.left) : undefined;
};
/** The operation a node declares or takes out of an object. Of the variables only one that gets a function is read. */
function operationAt(n) {
  const name = DECLARES.some((is) => is(n)) || ts.isParameterPropertyDeclaration(n, n.parent) ? nameText(n.name)
    : ts.isElementAccessExpression(n) ? stringText(n.argumentExpression)
    : ts.isBindingElement(n) && ts.isObjectBindingPattern(n.parent) && !n.dotDotDotToken && !inSignatureOnly(n) ? nameInPattern(n) : nameText(givenFunction(n));
  return TASK_OPERATIONS.includes(name) ? name : undefined;
}
/** What a file has of its own for the tasks of a project tool: `task table <name>`, `operation <name>` (cinatra#8001). */
function taskPlaces({ file, text }, tables) {
  const places = tables.filter((t) => forTasks(t.columns)).map((t) => `task table ${t.name}`);
  walk(ts.createSourceFile(file, text, ts.ScriptTarget.ESNext, true), (n) => {
    const operation = operationAt(n);
    if (operation) places.push(`operation ${operation}`);
  });
  return numbered(places);
}
/** Every place of a file's own source that counts: its tables of a project tool, then what it has for tasks. */
function ownPlaces(source) {
  const tables = [...tablesOf(source), ...textTablesOf(source)];
  return [...tableImports(tables), ...taskPlaces(source, tables)];
}
/** The schema library of core, and its functions that take a list of fields. */
const ZOD = /^zod(\/|$)/;
const ZOD_OBJECTS = ["object", "strictObject", "looseObject"];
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
  // What a type is depends on these options (`strict` above all), so they are the product's own.
  const { options: product, errors } = ts.convertCompilerOptionsFromJson(config.config.compilerOptions, repoRoot);
  if (errors.length) throw new Error(ts.flattenDiagnosticMessageText(errors[0].messageText, " "));
  const options = { ...product, noEmit: true, incremental: false, allowJs: false, types: [], paths };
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

/** Every watched import and every use of a watched member in core, `<file> <name>`, and every type for tasks. */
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
  /** True when a module gives this export as a value: its own, or over an `export *` that is not `export type *`. */
  const givesValue = (module, symbol, seen = new Set()) => {
    if (!module || seen.has(module)) return false;
    seen.add(module);
    return module.exports.has(symbol.escapedName) || (module.exports.get("__export")?.declarations ?? [])
      .some((d) => !d.isTypeOnly && givesValue(moduleOf(d.moduleSpecifier, fileOf(module)), symbol, seen));
  };
  /** The watched names a module declares or passes on, over as many files as there are. An `export *` leaves the default out. */
  const holds = (module, overStar = false) => moduleExports(module).filter((s) => !(overStar && s.name === "default"))
    .filter((s) => isContract(nameOf(s)) || givesValue(module, s)).map(nameOf).filter(Boolean);

  const waysOf = (type) => (type.isUnion() ? type.types : [type]);
  const PLAIN = ts.TypeFlags.StringLike | ts.TypeFlags.NumberLike | ts.TypeFlags.BigIntLike | ts.TypeFlags.BooleanLike | ts.TypeFlags.Undefined | ts.TypeFlags.Null | ts.TypeFlags.Never;
  const WIDENS = [ts.SyntaxKind.VariableDeclaration, ts.SyntaxKind.VariableDeclarationList, ts.SyntaxKind.PropertyDeclaration, ts.SyntaxKind.PropertyAssignment, ts.SyntaxKind.ObjectLiteralExpression,
    ts.SyntaxKind.ArrayLiteralExpression, ts.SyntaxKind.ParenthesizedExpression, ts.SyntaxKind.ArrowFunction];
  const VALUE_WORDS = [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword];
  const isTypeScripts = (d) => program.isSourceFileDefaultLibrary(d.getSourceFile());
  const NO_FIELD = ts.TypeFlags.Never | ts.TypeFlags.Undefined;
  const NO_VALUE = ts.TypeFlags.Any | ts.TypeFlags.Never | ts.TypeFlags.Undefined | ts.TypeFlags.Null | ts.TypeFlags.Void;
  /** In full, not only by the name it has, and also what stands in no source that way (`[]`, a class without a name). */
  const WRITTEN_OUT = ts.NodeBuilderFlags.NoTruncation | ts.NodeBuilderFlags.InTypeAlias | ts.NodeBuilderFlags.IgnoreErrors;
  /**
   * True for a type that depends on a type parameter, of whatever kind it is: the parameter stands in it when TypeScript
   * writes the type out. One that the type declares itself (`<X>(x: X) => X`, the key of a mapped type) is none.
   */
  const isOpen = (type) => {
    const named = [];
    const own = new Set();
    walk(checker.typeToTypeNode(type, undefined, WRITTEN_OUT), (n) => {
      if (ts.isTypeParameterDeclaration(n)) own.add(n.name.symbol);
      else if (ts.isIdentifier(n) && n.symbol?.flags & ts.SymbolFlags.TypeParameter) named.push(n.symbol);
    });
    return named.some((symbol) => !own.has(symbol));
  };
  /** False for a member that is only ever a function, never there or not known, and for one of TypeScript's own types (`name` of an `Error`). */
  const isField = (member) => TASK_WORDS.has(plain(member.name)) && !member.declarations?.some(isNameUnread) && !(member.declarations?.length && member.declarations.every(isTypeScripts))
    && waysOf(checker.getTypeOfSymbol(member)).some((t) => !(t.flags & NO_VALUE) && !t.getCallSignatures().length) && !isOpen(checker.getTypeOfSymbol(member));
  /** The names a key is written with: `"a"` or `"a" | "b"`. Undefined for a computed key. */
  const namesOfKey = (key) => {
    if (ts.isLiteralTypeNode(key) && ts.isStringLiteralLike(key.literal)) return [key.literal.text];
    const each = ts.isUnionTypeNode(key) ? key.types.map(namesOfKey) : [undefined];
    return each.includes(undefined) ? undefined : each.flat();
  };
  const isSignature = (n) => ts.isCallSignatureDeclaration(n) || ts.isConstructSignatureDeclaration(n);
  /**
   * `keys`: the written keys that take a member out of what is read, the next one first. Each has a `name`, and is `inIndex` when the
   * type it is taken from, or one of its choices, has no such member that a source writes. `isOwn`: the interface or the class it is taken from writes it itself, so its
   * bases say nothing about it. `names`: what the key of a mapped type stands for then. `take`: the part of a function that
   * `Parameters` or `ReturnType` takes, the next one first.
   */
  const unseen = (keys = [], names = new Map()) => ({ before: new Map(), keys, names, take: [] });
  /** True when this was read before with the same keys: a type that holds itself. */
  const wasSeen = ({ before, keys, take }, open, what) => {
    const at = JSON.stringify([open, keys, take]);
    const set = before.get(at) ?? before.set(at, new Set()).get(at);
    return set.has(what) || !set.add(what);
  };
  /** True for a list: an element is a part of how the type is written, not a member in it. */
  const isList = (type) => waysOf(checker.getBaseConstraintOfType(type) ?? type).every((way) => {
    const at = checker.getIndexInfoOfType(way, ts.IndexKind.Number)?.declaration;
    return at !== undefined && isTypeScripts(at);
  });
  /** True for a `Record` or a mapped type that cannot hold the key taken out: it says nothing about that member. A type parameter in its keys is asked for apart. */
  const lacksKey = (part, keys, [key]) => !checker.getPropertyOfType(checker.getTypeFromTypeNode(part), key.name) && !isKeyOf(key.name, checker.getTypeFromTypeNode(keys));
  /** True when a written key is one of these keys: `"row"` of `string`, `"1"` of `string` and of `number`. */
  const isKeyOf = (key, keys) => [checker.getStringLiteralType(key), ...(String(Number(key)) === key ? [checker.getNumberLiteralType(Number(key))] : [])].some((k) => checker.isTypeAssignableTo(k, keys));
  /** True when a type gives this key by an index signature (`[id: string]: Row`), or a `Record` with `string` as key, and not by a member. */
  const isIndexed = (type, name) => !checker.getPropertyOfType(type, name) && checker.getIndexInfosOfType(type).some((info) => isKeyOf(name, info.keyType));
  /** The key that stands for one that is only known as a `string` or a `number`: no member has it, so it leads to the index signature, as in TypeScript. */
  const indexKeyOf = (type) => (type.flags & ts.TypeFlags.String ? "\0" : type.flags & ts.TypeFlags.Number ? String(-Number.MAX_VALUE) : undefined);
  /** What is read below the key that was taken. */
  const below = (seen) => ({ ...seen, keys: seen.keys.slice(1) });
  /** True when the next key is not given by a member that this type writes: it has none, or what was made of it (`Omit`) has none any more. */
  const isNoMember = (type, [key]) => key !== undefined && (key.inIndex || !checker.getPropertyOfType(type, key.name));
  /** True for a member that these interfaces or classes write in their own body: it does not depend on their bases. */
  const isOwnOf = (owners) => (d) => owners?.includes(ts.isParameter(d) ? d.parent.parent : d.parent);
  /**
   * What gives a declaration its type: the type written at it, else its value. A function has more than one such part; `Parameters` and `ReturnType` take one kind of them.
   * A parameter has only its written type: without one, TypeScript can take it from the place the function is given to.
   */
  const partsOf = (d, take) => (ts.isFunctionLike(d) ? [...(take === "result" ? [] : d.parameters.map((p) => p.type)), ...(take === "parameters" && !ts.isAccessor(d) ? [] : [d.type ?? (d.body && !ts.isBlock(d.body) ? d.body : undefined)])]
    : ts.isParameter(d) ? [d.type] : ts.isShorthandPropertyAssignment(d) ? [d.name] : isChosenByValue(d) ? [d.type, d.initializer] : [d.type ?? d.initializer]);
  /** True for a variable with several types written at it: TypeScript takes the one that its first value has. `null`, `undefined` and `boolean` are no choice. */
  const isChosenByValue = (d) => ts.isVariableDeclaration(d) && Boolean(d.type && d.initializer)
    && waysOf(checker.getTypeFromTypeNode(d.type)).filter((t) => !(t.flags & (ts.TypeFlags.BooleanLike | ts.TypeFlags.Null | ts.TypeFlags.Undefined))).length > 1;
  const partUnread = (part, seen, open) => !part || (ts.isTypeNode(part) ? hasUnread : valueUnread)(part, seen, open);
  /** What is read inside a function: there the next `take` counts. */
  const inside = (n, seen) => (ts.isFunctionLike(n) && !ts.isAccessor(n) ? { ...seen, take: seen.take.slice(1) } : seen);
  const declarationUnread = (n, seen, open) => partsOf(n, seen.take[0]).some((part) => partUnread(part, inside(n, seen), open));
  /**
   * `partUnread` for one of several values. TypeScript can make one type of them all, with the members that only one of them
   * writes. So the member that is taken out is looked for in each of them, as far down as there are keys. Of a list it is one of its elements.
   */
  const eachUnread = (part, seen, open) => {
    const [key] = seen.keys;
    if (!part || !key) return partUnread(part, seen, open);
    let type = typeAt(part);
    for (const before = new Set(); type && isList(type) && !before.has(type);) {
      before.add(type);
      const element = checker.getIndexTypeOfType(type, ts.IndexKind.Number);
      type = element && checker.getNonNullableType(element);
    }
    // A type that is not decided yet (`Props[K]`) has the members of all that it can be.
    return type && !(type.flags & ts.TypeFlags.Instantiable) && (checker.getPropertyOfType(type, key.name) || isIndexed(type, key.name))
      ? memberUnread(part, key.name, below(seen), open, type)
      : partUnread(part, seen, open);
  };
  const typeAt = (node) => checker.getNonNullableType(ts.isTypeNode(node) ? checker.getTypeFromTypeNode(node) : checker.getTypeAtLocation(node));
  /**
   * `hasUnread` for a value. Read is one that core writes out: a text, a number, `true`, `null`, a list or an object in
   * braces, also with `as`, `satisfies` or in `Object.freeze`, a function whose types are written or that gives such a value
   * without a body in braces, and the name of a variable, a parameter or a function that is declared with a type or with such a value.
   */
  const valueUnread = (node, seen, open) => {
    if (ts.isAssertionExpression(node) && !ts.isConstTypeReference(node.type)) return hasUnread(node.type, seen, open);
    if (ts.isAssertionExpression(node) || ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node)) return valueUnread(node.expression, seen, open);
    // The type behind `satisfies` says whether a text in the value stays that text and whether a list has fixed places. So the value is
    // not read, unless both are fixed before (`as const`).
    if (ts.isSatisfiesExpression(node)) {
      const value = ts.skipParentheses(node.expression);
      const isFixed = ts.isAssertionExpression(value) && ts.isConstTypeReference(value.type) && !holdsCode(value.expression);
      return !isFixed || valueUnread(node.expression, seen, open);
    }
    // A text, a number, `true` or `null`: no other part stands in its type.
    if (ts.isLiteralExpression(node) || ts.isPrefixUnaryExpression(node) || VALUE_WORDS.includes(node.kind)) return false;
    // A template is any `string` where it only becomes the value of a name, a member or a list, or what an arrow function gives. Elsewhere (`as const`, a key, what is
    // given to `Object.freeze`) TypeScript can keep the text that is put together: then each part counts.
    if (ts.isTemplateExpression(node)) {
      const isAnyText = ts.isStatement(ts.findAncestor(node.parent, (up) => ts.isStatement(up) || !WIDENS.includes(up.kind)));
      return !isAnyText && node.templateSpans.some((span) => valueUnread(span.expression, unseen(), false));
    }
    if (ts.isArrayLiteralExpression(node)) return node.elements.some((e) => eachUnread(ts.isSpreadElement(e) ? e.expression : e, seen, open));
    if (ts.isObjectLiteralExpression(node)) {
      // As in a type in braces, what a member holds counts only when members are taken out. What is spread in can take the place of a member, so it is read with its bases.
      const spread = { ...seen, keys: seen.keys.map((key) => ({ ...key, isOwn: false })) };
      // A key that is put together (`[id]: row`) makes an index signature of the members: each of them counts.
      const type = checker.getTypeAtLocation(node);
      const inIndex = !open && isNoMember(type, seen.keys) && checker.getIndexInfosOfType(type).some((info) => isKeyOf(seen.keys[0].name, info.keyType));
      return node.properties.some((p) => isNameUnread(p) || (ts.isSpreadAssignment(p) ? valueUnread(p.expression, spread, open)
        : open ? declarationUnread(p, seen, false) : inIndex && partsOf(p).some((part) => eachUnread(part, below(seen), false))));
    }
    if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) return declarationUnread(node, seen, open);
    // A type given to `Object.freeze<T>(...)` says what comes back, not the value.
    if (ts.isCallExpression(node)) return !isFreeze(node.expression) || node.arguments.length !== 1 || (node.typeArguments ?? node.arguments).some((part) => partUnread(part, seen, open));
    return ts.isIdentifier(node) ? nameUnread(node, seen, open) : accessUnread(node, seen, open);
  };
  /**
   * True for a key, when something from outside or not written out stands in it: then it is not known which members it names.
   * Which element a number takes out of a list says nothing, when each of them has the same type.
   */
  const keyUnread = (key, from) => !waysOf(checker.getTypeAtLocation(key)).every((t) => t.flags & ts.TypeFlags.ESSymbolLike || (t.flags & ts.TypeFlags.Number && from && isList(from) && !waysOf(from).some(checker.isTupleType)))
    && valueUnread(key, unseen(), false);
  /** The same for the name of a member that is put together, in an object, in braces of a type, in an interface or in a class. */
  const isNameUnread = ({ name }) => name !== undefined && ts.isComputedPropertyName(name) && keyUnread(name.expression);
  /** True when a function or a call stands in a value: what that gives is not fixed by an `as const` around it. */
  const holdsCode = (node) => ts.isFunctionLike(node) || ts.isCallExpression(node) || Boolean(ts.forEachChild(node, holdsCode));
  /** True for a condition and for a type of TypeScript's own that can hold one. `Parameters`, `ReturnType` and `NonNullable` choose no function. */
  const isChoice = (node) => ts.isConditionalTypeNode(node) || (ts.isTypeReferenceNode(node) && !["Parameters", "ReturnType", "NonNullable"].includes(node.typeName.getText())
    && Boolean(declared(checker.getSymbolAtLocation(node.typeName))?.declarations?.every(isTypeScripts)));
  const isFreeze = (n) => ts.isPropertyAccessExpression(n) && n.name.text === "freeze" && Boolean(checker.getSymbolAtLocation(n.name)?.declarations?.every(isTypeScripts));
  /** True when a condition gives a name or a member a part of its own (`isDated(x)`). One of the choices it was declared with, or a text or a number, is none. */
  const isMadeNarrower = (here, declaredTypes) => {
    const choices = declaredTypes.flatMap(waysOf);
    return waysOf(checker.getTypeAtLocation(here)).some((t) => !choices.includes(t) && !(t.flags & PLAIN));
  };
  /** `valueUnread` for a name. */
  const nameUnread = (name, seen, open) => {
    const symbol = declared(ts.isShorthandPropertyAssignment(name.parent) ? checker.getShorthandAssignmentValueSymbol(name.parent) : checker.getSymbolAtLocation(name));
    if (!symbol?.declarations?.length) return name.text !== "undefined"; // `undefined` is declared nowhere
    return isMadeNarrower(name, [checker.getTypeOfSymbol(symbol)]) || symbolUnread(symbol, seen, open);
  };
  const symbolUnread = (symbol, seen, open) => {
    const values = (symbol?.declarations ?? []).filter((d) => !ts.isTypeAliasDeclaration(d) && !ts.isInterfaceDeclaration(d)); // a type can have the same name
    return !values.length || values.some((d) => !(ts.isFunctionDeclaration(d) || ((ts.isVariableDeclaration(d) || ts.isParameter(d)) && ts.isIdentifier(d.name))) || (!wasSeen(seen, open, d) && declarationUnread(d, seen, open)));
  };
  /** True for a member of an enum, and for a static field of a class that is written as a text or a number: nothing else stands in its type. */
  const isWrittenText = (d) => ts.isEnumMember(d) || (ts.isPropertyDeclaration(d) && !d.type && d.initializer !== undefined && ts.isLiteralExpression(d.initializer));
  /** `valueUnread` for a member taken out of a value: `a.b`, `a["b"]`, `a[KEY]` or `a[0]`. The type of a key says which members it can name. */
  const accessUnread = (node, seen, open) => {
    const inBrackets = ts.isElementAccessExpression(node);
    if (!inBrackets && !ts.isPropertyAccessExpression(node) && !ts.isQualifiedName(node)) return true;
    const object = ts.isQualifiedName(node) ? node.left : node.expression;
    const name = ts.isQualifiedName(node) ? node.right : node.name;
    const from = checker.getNonNullableType(checker.getTypeAtLocation(object));
    const keyTypes = inBrackets ? waysOf(checker.getTypeAtLocation(node.argumentExpression)) : [];
    const keys = inBrackets ? keyTypes.map((t) => (t.isStringLiteral() || t.isNumberLiteral() ? String(t.value) : indexKeyOf(t))) : [name.text];
    const isKnown = !keys.includes(undefined);
    const members = isKnown ? keys.map((key) => checker.getPropertyOfType(from, key)) : checker.getPropertiesOfType(from);
    const indexed = checker.getIndexInfosOfType(from).map((info) => info.type);
    if (isMadeNarrower(name ?? node, [...members.filter(Boolean).map((m) => checker.getTypeOfSymbol(m)), ...indexed])) return true;
    if (inBrackets && keyUnread(node.argumentExpression, from)) return true;
    const holder = declared(checker.getSymbolAtLocation(object))?.flags;
    if (holder & (ts.SymbolFlags.Enum | ts.SymbolFlags.Class) && members.length && members.every((m) => m?.declarations?.length && m.declarations.every(isWrittenText))) return false;
    if (holder & ts.SymbolFlags.Namespace) return members.some((m) => !m || symbolUnread(declared(m), seen, open));
    // An element of a list is taken as a whole.
    if (inBrackets && isList(from) && keyTypes.every((t) => t.flags & ts.TypeFlags.NumberLike)) return valueUnread(object, seen, open);
    if (!isKnown) return open || valueUnread(object, seen, true);
    return keys.some((key) => memberUnread(object, key, seen, open));
  };
  /** `hasUnread` for the member that a written key takes out of a type, or a name out of a value. */
  const memberUnread = (object, key, seen, open, from = typeAt(object)) => {
    const member = checker.getPropertyOfType(from, key);
    if (!member && (isList(from) || !isIndexed(from, key))) return open || partUnread(object, seen, true);
    const written = (member?.declarations ?? []).filter((d) => !ts.isSetAccessor(d));
    if (open && !written.length) return true; // a member of a member that no source writes
    // What an interface or a class writes itself does not depend on its bases: only a value or a generic type on the way there counts.
    const isOwn = written.length > 0 && written.every(isOwnOf(from.symbol?.declarations));
    const inIndex = waysOf(from).some((way) => !checker.getPropertyOfType(way, key)?.declarations?.length);
    const above = { ...seen, keys: [{ name: key, inIndex, isOwn }, ...seen.keys] };
    // What a mapped type gives is written in it, not in the type it maps over.
    if (from.symbol?.declarations?.some((d) => ts.isMappedTypeNode(d) && !isTypeScripts(d))) return open || partUnread(object, above);
    if (partUnread(object, above)) return true;
    return written.some((d) => partsOf(d, seen.take[0]).some((part) => !part || (!wasSeen(seen, open, part) && eachUnread(part, inside(d, seen), open))));
  };
  /** True when an index signature gives the next key. */
  const givesKey = (signature, keys) => {
    const holder = signature.parent;
    const type = ts.isTypeLiteralNode(holder) ? checker.getTypeFromTypeNode(holder) : checker.getDeclaredTypeOfSymbol(holder.symbol);
    return isNoMember(type, keys) && isKeyOf(keys[0].name, checker.getTypeFromTypeNode(signature.parameters[0].type));
  };
  /**
   * True when a written type takes in a part that this check does not read, or when that is not clear: a part from
   * outside the repository, the type of a value that is not written out (`valueUnread`), or a type parameter outside a member, through as
   * many names, bases and arguments as there are. What a member holds is a part only when the member is taken out: the
   * one that a written key names (`A["b"]`), and any (`open`) with a computed key.
   */
  const hasUnread = (node, above, open = false) => {
    // A condition, `Extract` among them, chooses a function by all of its parts.
    const seen = above.take.length && isChoice(node) ? { ...above, take: [] } : above;
    if (ts.isImportTypeNode(node) && node.isTypeOf) return true;
    if (seen.take.length && (ts.isFunctionTypeNode(node) || isSignature(node))) return declarationUnread(node, seen, open);
    if (ts.isTypeElement(node) && isNameUnread(node)) return true;
    // An index signature is asked for when the key that is taken out is none of the members beside it.
    if (ts.isTypeElement(node) && !open && !isSignature(node)) return ts.isIndexSignatureDeclaration(node) && givesKey(node, seen.keys) && eachUnread(node.type, below(seen), false);
    // An `any` that is written out is known. A piece of a template (`-${string}`) is no type by itself.
    if (ts.isTypeNode(node) && !ts.isTemplateLiteralTypeSpan(node)) {
      const type = checker.getTypeFromTypeNode(node);
      if (type.flags & ts.TypeFlags.Any && type !== checker.getAnyType()) return true;
    }
    if (ts.isTypeQueryNode(node)) return valueUnread(node.exprName, seen, open); // what is given to it (`typeof f<Row>`) stands where a type parameter does, and that is not read
    if (ts.isIndexedAccessTypeNode(node)) {
      const key = ts.isTypeReferenceNode(node.indexType) ? seen.names.get(checker.getSymbolAtLocation(node.indexType.typeName)) : undefined;
      const keys = key === undefined ? namesOfKey(node.indexType) : [key];
      if (keys) return keys.some((key) => memberUnread(node.objectType, key, seen, open));
      // An element of a list is taken as a whole.
      const [from, keyType] = [checker.getTypeFromTypeNode(node.objectType), checker.getTypeFromTypeNode(node.indexType)];
      const isElement = waysOf(keyType).every((t) => t.flags & ts.TypeFlags.NumberLike) && isList(from);
      const names = waysOf(keyType).map((t) => (t.isStringLiteral() || t.isNumberLiteral() ? String(t.value) : isIndexed(from, indexKeyOf(t) ?? "") ? indexKeyOf(t) : undefined));
      if (!isElement && names.length && !names.includes(undefined)) return hasUnread(node.indexType, { ...seen, keys: [], take: [] }) || names.some((name) => memberUnread(node.objectType, name, seen, open));
      if (open && !isElement) return true; // a member of a member
      return hasUnread(node.objectType, seen, open || !isElement) || hasUnread(node.indexType, { ...seen, keys: [], take: [] });
    }
    if (ts.isMappedTypeNode(node) && !open) {
      if (hasUnread(node.typeParameter, { ...seen, keys: [], take: [] })) return true;
      if (!seen.keys.length || (!node.nameType && lacksKey(node, node.typeParameter.constraint, seen.keys))) return false; // what its members hold
      const [taken, ...keys] = seen.keys;
      const names = new Map(seen.names);
      if (!node.nameType) names.set(checker.getSymbolAtLocation(node.typeParameter.name), taken.name);
      return eachUnread(node.type, { ...seen, keys, names }, false);
    }
    const name = ts.isTypeReferenceNode(node) ? node.typeName : ts.isExpressionWithTypeArguments(node) ? node.expression : ts.isImportTypeNode(node) ? node.qualifier : undefined;
    const symbol = name && declared(checker.getSymbolAtLocation(name));
    if (symbol && takesUnread(symbol, seen, open)) return true;
    const take = symbol?.declarations?.every(isTypeScripts) ? { Parameters: "parameters", ReturnType: "result" }[symbol.name] : undefined;
    if (take) return hasUnread(node.typeArguments[0], { ...seen, take: [take, ...seen.take] }, open);
    // Below a member only the member itself counts: also one of a mapped type or of a `Record`.
    const isRecord = symbol?.name === "Record" && symbol.declarations.every(isTypeScripts);
    if (isRecord && !open && (!seen.keys.length || lacksKey(node, node.typeArguments[0], seen.keys))) return hasUnread(node.typeArguments[0], { ...seen, keys: [], take: [] }); // the rest is what its members hold
    if (isRecord && !open) return hasUnread(node.typeArguments[0], { ...seen, keys: [], take: [] }) || eachUnread(node.typeArguments[1], below(seen), false);
    // What is given to a type of core stands only in its members: one that is itself made of its type parameter is not read.
    if (symbol?.declarations?.some((d) => d.typeParameters && !isTypeScripts(d))) return false;
    const holdsMembers = ts.isTypeElement(node) || ts.isMappedTypeNode(node) || isRecord;
    return Boolean(ts.forEachChild(node, (child) => hasUnread(child, seen, open && !holdsMembers)));
  };
  const takesUnread = (symbol, seen = unseen(), open = false) => {
    if (wasSeen(seen, open, symbol)) return false;
    return (symbol.declarations ?? []).filter((d) => !isTypeScripts(d)).some((d) => {
      if (ts.isTypeParameterDeclaration(d)) return !ts.isMappedTypeNode(d.parent); // the key of a mapped type is known
      if (!(ts.isTypeAliasDeclaration(d) || ts.isInterfaceDeclaration(d) || ts.isClassLike(d))) return false;
      if (open && ts.isClassDeclaration(d)) return true; // its members can be values
      if (d.members?.some(isNameUnread)) return true;
      const bases = (d.heritageClauses ?? []).filter((h) => h.token === ts.SyntaxKind.ExtendsKeyword).flatMap((h) => h.types);
      const members = (d.members ?? []).filter((m) => ts.isIndexSignatureDeclaration(m) || (ts.isInterfaceDeclaration(d) && (open || isSignature(m))));
      return [...(ts.isTypeAliasDeclaration(d) ? [d.type] : seen.keys[0]?.isOwn ? [] : bases), ...members].some((part) => hasUnread(part, seen, open));
    });
  };
  const isForTasks = (type, counts = isField) => waysOf(type).some((t) => forTasks(checker.getPropertiesOfType(t).filter(counts).map((m) => m.name)));
  /** True for a part of an `A & B` that is read, or of a condition that is decided: there the whole says which members there are. */
  const isPartOfRead = ({ parent }) => (ts.isIntersectionTypeNode(parent) || ts.isConditionalTypeNode(parent)
    ? !hasUnread(parent, unseen())
    : (ts.isUnionTypeNode(parent) || ts.isParenthesizedTypeNode(parent)) && isPartOfRead(parent));
  /** True for a type for tasks that is written here, with a name or without one. TypeScript says which members it has. */
  const isTaskTypeAt = (n) => {
    if (ts.isTypeLiteralNode(n) || ts.isMappedTypeNode(n) || ts.isIntersectionTypeNode(n) || ts.isConditionalTypeNode(n)) {
      return isForTasks(checker.getTypeFromTypeNode(n)) && !hasUnread(n, unseen()) && !isPartOfRead(n);
    }
    if (!(ts.isInterfaceDeclaration(n) || ts.isTypeAliasDeclaration(n) || ts.isClassLike(n))) return false;
    const symbol = n.name ? checker.getSymbolAtLocation(n.name) : n.symbol;
    const type = checker.getDeclaredTypeOfSymbol(symbol);
    // What an interface or a class writes in its own body is known, whatever its base or its type parameters are.
    const isWrittenHere = (member) => isField(member) && Boolean(member.declarations?.some(isOwnOf(symbol.declarations)));
    return isForTasks(type) && (!takesUnread(symbol) || isForTasks(type, isWrittenHere));
  };
  /** True for a call that makes a schema of a list of fields: `z.object`, `z.strictObject` or `z.looseObject`, by whatever name the file imports zod. */
  const isSchemaCall = (n) => {
    if (!ts.isCallExpression(n) || !ts.isPropertyAccessExpression(n.expression) || !ZOD_OBJECTS.includes(n.expression.name.text)) return false;
    return Boolean(checker.getSymbolAtLocation(n.expression.expression)?.declarations?.some((d) => {
      if (!(ts.isImportSpecifier(d) || ts.isImportClause(d) || ts.isNamespaceImport(d))) return false;
      const from = ts.findAncestor(d, ts.isImportDeclaration)?.moduleSpecifier.text;
      return from !== undefined && ZOD.test(from) && (!ts.isImportSpecifier(d) || ["z", "default"].includes((d.propertyName ?? d.name).text));
    }));
  };
  /** Each list of names once, whatever their order. */
  const distinct = (lists) => [...new Set(lists.map((names) => [...new Set(names)].sort().join()))].map((names) => names.split(",").filter(Boolean));
  const isTaskWord = (name) => name !== undefined && TASK_WORDS.has(plain(name));
  /**
   * The names of TASK_NAMES and TASK_FIELDS in a list of fields, once for each choice it can be. TypeScript says which they are,
   * those of a list in another file among them. It knows none beside a part from outside, and none of a list with a type of zod's
   * own (`satisfies z.ZodRawShape`): so the list is also read as it is written, through the names, spreads and choices in it.
   */
  const fieldNames = (list, seen = []) => {
    const value = ts.skipOuterExpressions(list);
    const typed = waysOf(checker.getTypeAtLocation(value)).map((way) => checker.getPropertiesOfType(way).filter((m) => m.declarations?.length && !(checker.getTypeOfSymbol(m).flags & NO_FIELD)).map((m) => m.name).filter(isTaskWord));
    return distinct([...typed, ...writtenNames(value, seen)]);
  };
  const writtenNames = (value, seen) => {
    if (ts.isObjectLiteralExpression(value)) {
      return value.properties.reduce((ways, p) => {
        const more = ts.isSpreadAssignment(p) ? fieldNames(p.expression, seen) : [[nameText(p.name) ?? checker.getSymbolAtLocation(p.name)?.name].filter(isTaskWord)];
        return distinct(ways.flatMap((way) => more.map((names) => [...way, ...names])));
      }, [[]]);
    }
    if (ts.isConditionalExpression(value)) return [value.whenTrue, value.whenFalse].flatMap((way) => fieldNames(way, seen));
    if (ts.isBinaryExpression(value) && LAST.includes(value.operatorToken.kind)) { // of `A && B` only B can be the list
      return [...(EITHER.includes(value.operatorToken.kind) ? [value.left] : []), value.right].flatMap((way) => fieldNames(way, seen));
    }
    const held = heldValue(value, seen);
    return held ? fieldNames(held, [...seen, value]) : [];
  };
  /**
   * What a frozen value, a name or a member stands for: the value it is declared with. The type of a dictionary can hide its
   * members (`Record<string, z.ZodRawShape>`, `Object.freeze`): then the member is looked for in the braces of the dictionary.
   */
  const heldValue = (node, seen) => {
    const value = ts.skipOuterExpressions(node);
    if (seen.includes(value)) return undefined;
    if (ts.isCallExpression(value)) return isFreeze(value.expression) ? value.arguments[0] : undefined;
    const key = ts.isElementAccessExpression(value) ? stringText(value.argumentExpression) : ts.isPropertyAccessExpression(value) ? value.name.text : undefined;
    if (key === undefined && !ts.isIdentifier(value)) return undefined;
    const at = declared(checker.getSymbolAtLocation(ts.isElementAccessExpression(value) ? value.argumentExpression : value))?.valueDeclaration;
    if (at && (ts.isPropertyAssignment(at) || (ts.isVariableDeclaration(at) && ts.isIdentifier(at.name))) && at.initializer) return at.initializer;
    const passed = [...seen, value];
    let holder = key === undefined ? undefined : value.expression;
    while (holder && !ts.isObjectLiteralExpression(ts.skipOuterExpressions(holder))) {
      const next = heldValue(holder, passed);
      passed.push(ts.skipOuterExpressions(holder));
      holder = next;
    }
    return holder && ts.skipOuterExpressions(holder).properties.findLast((p) => ts.isPropertyAssignment(p) && nameText(p.name) === key)?.initializer;
  };
  /** True for a schema for tasks. What a field holds is not asked: a nested schema counts by its own fields. */
  const isTaskSchemaAt = (n) => isSchemaCall(n) && n.arguments.length > 0 && fieldNames(n.arguments[0]).some(forTasks);

  const imports = [];
  const taskTypes = [];
  const read = files.filter((f) => !f.startsWith(`${dirname(SDK)}/`));
  for (const rel of read) {
    const sf = source(rel);
    const found = new Set();
    const members = [];
    const taskNodes = new Set();
    const lineOf = (n) => sf.getLineAndCharacterOfPosition(n.getStart()).line + 1;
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
      // What stands inside a type for tasks is a part of it, not one more.
      if (!ts.findAncestor(n, (up) => taskNodes.has(up)) && isTaskTypeAt(n)) {
        taskNodes.add(n);
        taskTypes.push(`${rel} type ${n.name?.text ?? `without a name in line ${lineOf(n)}`}`);
      } else if (!ts.findAncestor(n, (up) => taskNodes.has(up)) && isTaskSchemaAt(n)) {
        taskNodes.add(n);
        taskTypes.push(`${rel} schema in line ${lineOf(n.expression.name)}`);
      }
      if (ts.isImportSpecifier(n) || ts.isExportSpecifier(n)) take(checker.getSymbolAtLocation(n.name), false);
      else if (ts.isImportClause(n) && n.name) take(checker.getSymbolAtLocation(n.name), false);
      else if (ts.isNamespaceImport(n)) takeWhole(n.parent.parent.moduleSpecifier, n.parent.isTypeOnly);
      else if (ts.isExportDeclaration(n) && n.moduleSpecifier && !n.exportClause) for (const name of holds(moduleOf(n.moduleSpecifier, rel), true)) { if (!n.isTypeOnly || isContract(name)) found.add(name); }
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
  for (const file of read) {
    for (const name of ownPlaces({ file, text: source(file).text })) {
      project.add(name);
      imports.push(`${file} ${name}`);
    }
  }
  return { filesRead: read.length, imports, project, taskTypes };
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

/** The base's list, with the places of a file's own taken from the base's source, not from the list. */
function withBasePlaces(base, head, repoRoot, ref) {
  const listed = (base?.recorded ?? []).map((e) => ({ ...e, imports: e.imports.filter((i) => !isOwnPlace(i)) }));
  const held = head.recorded.filter((e) => e.imports.some(isOwnPlace)).map(({ file }) => {
    const read = readFileAtBase(repoRoot, ref, file);
    return { file, imports: read.ok ? ownPlaces({ file, text: read.text }) : [] };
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
  fail(`core declares a table or an operation for tasks that is not on the list (a table with ${TASK_NAMES.join(" or ")}, together with a planning field: ${TASK_FIELDS.join(", ")}; or an operation of a project tool). A project tool keeps its own projects and tasks, and an agent works with them. If the table has nothing to do with a project tool, name it to the maintainers: the list of fields is then made narrower (cinatra#8001)`, unlisted.filter((k) => isTaskPlace(nameOf(k))).map((k) => `+ ${k}`));
  fail(`core declares a type for tasks, or a zod schema that lists its fields: ${TASK_NAMES.join(" or ")}, together with a planning field (${TASK_FIELDS.join(", ")}). A project tool keeps its own projects and tasks, and an agent works with them. It is not put on the list. If it has nothing to do with a project tool, name it to the maintainers: the list of fields is then made narrower (cinatra#8001)`, found.taskTypes.map((k) => `+ ${k}`));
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
