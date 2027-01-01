// @vitest-environment node
//
// No card of the embedded conversation may gain a link or a router call that
// moves the frame (cinatra#6985). The frame stands on a customer's site, so an
// app page opens in a new tab there.
//
// WHAT IS READ. The source of every first-party module the conversation loads:
// the walk starts at the two ENTRIES below and follows static imports,
// re-exports and `import("…")` through `src/` and `packages/`, a statement
// marked `import type` or `export type` as a whole aside. A "use server" module
// is read and not followed. Extension packages (`extensions/`) and installed
// libraries are not read.
//
// WHICH FORMS.
// - A JSX element with `href`, and an `<a>`, `<area>` or `next/link` element
//   that takes spread props.
// - `<form action>`, and `formAction` on any element.
// - `push`, `replace`, `back`, `forward` of a router: called, handed on without
//   a call, or destructured from the router. A router is `useRouter()`, a name
//   it is assigned to, or any name that ends in "router".
// - `location`, `location.href`, `.pathname` or `.search` assigned;
//   `location.assign()` and `.replace()`; `history.back()`, `.forward()`, `.go()`.
// - `window.open()` with a target that is `_self`, `_top`, `_parent` or not a
//   literal, and a bare `open()` with one of those three literals.
// - `redirect()` and `permanentRedirect()` of `next/navigation`;
//   `showUndoToast()` (its Undo action moves the router).
// - A string or template literal with `<a ` and no `target="_blank"`.
//
// A form passes when it opens a new tab as written (`AppRouteLink`, a literal
// `target="_blank"` with no spread after it) or cannot leave the page (an
// address that starts with `#`, `mailto:` or `tel:`); the address of `link`,
// `image` and `use` is only loaded. Every other one stands in RECORD with its
// reason: the roads of /chat in a module both surfaces draw are recorded, never
// asked to change. A link there takes `AppRouteLink`, which opens a new tab in
// the embedded conversation only.
//
// red-first-pin: the walk reads the modules that draw the cards
// red-first-pin: a part recorded as not drawn is drawn by no module the walk reads
// red-first-pin: reports each form that moves the frame
// red-first-pin: passes each form that keeps the frame where it is
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { beforeAll, describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "../../..");

const ENTRIES = [
  "src/app/embed/assistant/embed-assistant-client.tsx",
  // The built-in field renderers, registered for every page.
  "src/app/field-renderer-init.tsx",
];

type Recorded = {
  file: string;
  form: string;
  why: string;
  /** The part the form stands in, which no card draws. */
  notDrawn?: string;
};

/** The places that pass without opening a new tab as written. It only shrinks. */
const RECORD: Recorded[] = [
  {
    file: "packages/agents/src/lifecycle-card-runtime.tsx",
    form: '<Link {...props} {...(brokered ? { target: "_blank", rel: "noreferrer noopener" } : {})}>',
    why: "AppRouteLink itself: a new tab in the embedded conversation",
  },
  {
    file: "packages/agents/src/markdown-render-core.ts",
    form: '`<a href="${safeAttr}"${newTab} class="${LINK_CLASSES}">${text}</a>`',
    why: "an app link in a message: newTab is set in the embedded conversation",
  },
  {
    file: "packages/chat/src/markdown-render.ts",
    form: '`<a href="${escapeHtml(safe)}"${appLinksInNewTab ? APP_LINK_NEW_TAB : ""} class="${LINK_CLASSES}">${safeLabel}</a>`',
    why: "an app link in a message: a new tab in the embedded conversation",
  },
  {
    file: "packages/chat/src/chat-attachment-refusal-notice.tsx",
    form: "<Link href={refusal.marketplaceHref}>",
    why: "takes target=_blank by a spread in the embedded conversation",
  },
  {
    file: "packages/agents/src/result-renderers/table-renderer.tsx",
    form: "<CellLink href={url}>",
    why: "CellLink draws an AppRouteLink",
  },
  {
    file: "packages/agents/src/review-island-open-record.ts",
    form: "window.open(url, target, features)",
    why: "its one caller passes _blank",
  },
  // The two roads of "Start new run" outside the embedded conversation.
  { file: "packages/agents/src/run-completion-affordances.tsx", form: "router.push(path)", why: "not in the embedded conversation: a launcher" },
  {
    file: "packages/agents/src/run-completion-affordances.tsx",
    form: "router.push(`/agents/${agentId}/${encodeURIComponent(result.runId)}`)",
    why: "not in the embedded conversation: a new run",
  },
  {
    file: "src/components/ui/pagination.tsx",
    form: "<a {...props}>",
    why: "the shared pagination part; the result table gives it addresses of the same page",
  },
  {
    file: "packages/agents/src/run-step-rail-extra-entry.tsx",
    form: "<Link href={`${reviewHrefBase}/${encodeURIComponent(entry.gate.reviewTaskId)}`}>",
    why: "the run page's rail; a card reads the module for its selection hook",
    notDrawn: "RailExtraEntry",
  },
  {
    file: "packages/agents/src/run-step-rail-extra-entry.tsx",
    form: "<Link href={`${reviewHrefBase}/${encodeURIComponent(entry.verification.reviewTaskId)}?view=verification`}>",
    why: "the run page's rail; a card reads the module for its selection hook",
    notDrawn: "RailExtraEntry",
  },
  {
    file: "packages/notifications/src/configuration-needs-row.tsx",
    form: "<Link href={connector.settingsHref}>",
    why: "loaded through the package's barrel, for a filter function",
    notDrawn: "ConfigurationNeedsRow",
  },
  {
    file: "packages/notifications/src/notifications-provider.tsx",
    form: '<Link href="/notifications">',
    why: "loaded through the package's barrel, for a filter function",
    notDrawn: "NotificationsBellTrigger",
  },
  {
    file: "packages/sdk-ui/src/connector-settings-dialog.tsx",
    form: "router.push(closeHref)",
    why: "loaded through the package's barrel",
    notDrawn: "ConnectorSettingsDialog",
  },
  {
    file: "src/components/data-safety/undo-toast.tsx",
    form: "router.push(undoDeepLink(id))",
    why: "the app shell's Undo host; only showUndoToast() reaches it, which is read as a form of its own",
    notDrawn: "UndoToastHost",
  },
];

const squeeze = (text: string) => text.replace(/\s+/g, " ").trim();

/** The methods of a router that move the page. */
const MOVES = /^(push|replace|back|forward)$/;

/** The window's location, under the names the window has. */
const LOCATION = /^((window|document|globalThis|self|top|parent)\.)*location$/;

/** The forms in one source file that could move the frame, in reading order. */
function movingForms(fileName: string, text: string): string[] {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const links = new Set(["a", "area"]);
  const routers = new Set(["useRouter()"]);
  const redirects = new Set<string>();
  const forms: string[] = [];
  const read = (node: ts.Node) => squeeze(node.getText(source));
  const isRouter = (name: string) => routers.has(name) || /router$/i.test(name);

  const bind = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const from = node.moduleSpecifier.text;
      const clause = node.importClause;
      if (from === "next/link" && clause?.name) links.add(clause.name.text);
      if (from === "next/navigation" && clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
        for (const element of clause.namedBindings.elements) {
          if (/^(redirect|permanentRedirect)$/.test((element.propertyName ?? element.name).text)) {
            redirects.add(element.name.text);
          }
        }
      }
    }
    if (ts.isVariableDeclaration(node) && node.initializer) {
      const from = read(node.initializer);
      if (ts.isIdentifier(node.name)) {
        if (from === "useRouter()") routers.add(node.name.text);
      }
      // A method taken off the router is called without the router's name.
      else if (isRouter(from) && /\b(push|replace|back|forward)\b/.test(read(node.name))) {
        forms.push(read(node));
      }
    }
    ts.forEachChild(node, bind);
  };
  bind(source);

  const element = (node: ts.JsxOpeningElement | ts.JsxSelfClosingElement) => {
    const tag = node.tagName.getText(source);
    const props = node.attributes.properties;
    const named = (name: string) =>
      props.find((p): p is ts.JsxAttribute => ts.isJsxAttribute(p) && p.name.getText(source) === name);
    const literal = (attribute: ts.JsxAttribute | undefined) => {
      const value = attribute?.initializer;
      const inner = value && ts.isJsxExpression(value) ? value.expression : value;
      if (!inner) return undefined;
      if (ts.isStringLiteralLike(inner)) return inner.text;
      return ts.isTemplateExpression(inner) ? inner.head.text : undefined;
    };
    const target = named("target");
    // A spread written after the target can replace it.
    const newTab =
      literal(target) === "_blank" &&
      !props.slice(props.indexOf(target!) + 1).some(ts.isJsxSpreadAttribute);

    for (const name of ["action", "formAction"]) {
      const action = named(name);
      if (action && (name === "formAction" || tag === "form") && !newTab) {
        forms.push(`<${tag} ${read(action)}>`);
      }
    }
    // An address that is only loaded, never followed.
    if (/^(link|image|use)$/.test(tag)) return;
    const href = named("href");
    const spreads = props.filter(ts.isJsxSpreadAttribute);
    if (!href && !(links.has(tag) && spreads.length > 0)) return;
    if (tag === "AppRouteLink" || newTab) return;
    if (/^(#|mailto:|tel:)/.test(literal(href) ?? "")) return;
    forms.push(`<${tag} ${href ? read(href) : spreads.map(read).join(" ")}>`);
  };

  const call = (node: ts.CallExpression) => {
    const callee = node.expression;
    if (ts.isIdentifier(callee)) {
      const [, into] = node.arguments;
      const intoThisWindow =
        callee.text === "open" && !!into && ts.isStringLiteralLike(into) && /^_(self|top|parent)$/.test(into.text);
      if (redirects.has(callee.text) || callee.text === "showUndoToast" || intoThisWindow) {
        forms.push(read(node));
      }
      return;
    }
    if (!ts.isPropertyAccessExpression(callee)) return;
    const on = read(callee.expression).replace(/\?$/, "");
    const method = callee.name.text;
    if (isRouter(on) && MOVES.test(method)) forms.push(read(node));
    if (LOCATION.test(on) && /^(assign|replace)$/.test(method)) forms.push(read(node));
    if (/(^|\.)history$/.test(on) && /^(back|forward|go)$/.test(method)) forms.push(read(node));
    if (/^(window|globalThis|self)$/.test(on) && method === "open") {
      const into = node.arguments[1];
      const elsewhere = !into || (ts.isStringLiteralLike(into) && !/^_(self|top|parent)$/.test(into.text));
      if (!elsewhere) forms.push(read(node));
    }
  };

  const visit = (node: ts.Node) => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) element(node);
    if (ts.isCallExpression(node)) call(node);
    // A method handed on moves the frame where it is called, out of sight here.
    if (
      ts.isPropertyAccessExpression(node) &&
      isRouter(read(node.expression)) &&
      MOVES.test(node.name.text) &&
      !(ts.isCallExpression(node.parent) && node.parent.expression === node)
    ) {
      forms.push(read(node));
    }
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      LOCATION.test(read(node.left).replace(/\.(href|pathname|search)$/, ""))
    ) {
      forms.push(read(node));
    }
    if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) {
      const written = read(node);
      if (/<a\s/.test(written) && !/target=\\?["']_blank/.test(written)) forms.push(written);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return forms;
}

/** The names of the parts a module draws. */
function drawnParts(fileName: string, text: string): Set<string> {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const parts = new Set<string>();
  const visit = (node: ts.Node) => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      parts.add(node.tagName.getText(source));
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return parts;
}

/** Every first-party module the entries load, with its source. */
function loadedModules(): Map<string, string> {
  const config = ts.readConfigFile(path.join(ROOT, "tsconfig.json"), ts.sys.readFile).config;
  const { options } = ts.parseJsonConfigFileContent(config, { ...ts.sys, readDirectory: () => [] }, ROOT);
  const cache = ts.createModuleResolutionCache(ROOT, (name) => name, options);
  const modules = new Map<string, string>();
  const queue = ENTRIES.map((entry) => path.join(ROOT, entry));
  while (queue.length > 0) {
    const file = queue.pop()!;
    const relative = path.relative(ROOT, file).split(path.sep).join("/");
    if (modules.has(relative)) continue;
    const text = fs.readFileSync(file, "utf8");
    modules.set(relative, text);
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const [first] = source.statements;
    if (first && ts.isExpressionStatement(first) && first.expression.getText(source).slice(1, -1) === "use server") {
      continue;
    }
    const specifiers: string[] = [];
    const visit = (node: ts.Node) => {
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
        const typeOnly = ts.isImportDeclaration(node) ? node.importClause?.isTypeOnly : node.isTypeOnly;
        if (!typeOnly && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
          specifiers.push(node.moduleSpecifier.text);
        }
      }
      if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const [from] = node.arguments;
        if (from && ts.isStringLiteralLike(from)) specifiers.push(from.text);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    for (const specifier of specifiers) {
      const found = ts.resolveModuleName(specifier, file, options, ts.sys, cache).resolvedModule;
      if (!found) continue;
      const resolved = fs.realpathSync(found.resolvedFileName);
      const inside = path.relative(ROOT, resolved).split(path.sep).join("/");
      if (!/^(src|packages)\//.test(inside) || /node_modules|__tests__|\.d\.ts$/.test(inside)) continue;
      if (/\.(tsx?|jsx?|mjs)$/.test(inside)) queue.push(resolved);
    }
  }
  return modules;
}

describe("links and router calls of the embedded conversation (cinatra#6985)", () => {
  let modules: Map<string, string>;
  let found: string[];

  beforeAll(() => {
    modules = loadedModules();
    found = [...modules]
      .flatMap(([file, text]) => movingForms(file, text).map((form) => `${file} | ${form}`))
      .sort();
  }, 120_000);

  it("the walk reads the modules that draw the cards", () => {
    expect([...modules.keys()]).toEqual(
      expect.arrayContaining([
        "packages/chat/src/conversation-column.tsx",
        "packages/chat/src/chat-messages-view.tsx",
        "packages/chat/src/inline-agent-run-card.tsx",
        "packages/agents/src/agentic-run-panel.tsx",
        "packages/agents/src/run-completion-affordances.tsx",
        "packages/agents/src/agent-hitl-screen-card.tsx",
        "packages/agents/src/result-renderers/card-list-renderer.tsx",
        "packages/agents/src/result-renderers/table-renderer.tsx",
        "packages/agents/src/review-gate-card.tsx",
        "packages/agents/src/schedule-proposal-card.tsx",
        "packages/agents/src/publish-decision-card-view.tsx",
        "packages/agents/src/grouped-setup-form-renderer.tsx",
      ]),
    );
  });

  it("no link or router call moves the frame without a record", () => {
    const left = [...found];
    for (const { file, form } of RECORD) {
      const at = left.indexOf(`${file} | ${form}`);
      if (at >= 0) left.splice(at, 1);
    }
    expect(left).toEqual([]);
  });

  it("every recorded place still stands in the source", () => {
    const left = [...found];
    const gone = RECORD.filter(({ file, form }) => {
      const at = left.indexOf(`${file} | ${form}`);
      if (at >= 0) left.splice(at, 1);
      return at < 0;
    });
    expect(gone).toEqual([]);
  });

  it("a part recorded as not drawn is drawn by no module the walk reads", () => {
    const parts = [...modules].map(([file, text]) => ({ file, drawn: drawnParts(file, text) }));
    const drawn = RECORD.flatMap(({ file, notDrawn }) =>
      parts
        .filter((other) => notDrawn && other.file !== file && other.drawn.has(notDrawn))
        .map((other) => `${other.file} draws ${notDrawn}`),
    );
    expect(drawn).toEqual([]);
  });

  it("reports each form that moves the frame", () => {
    const moving = [
      `import Link from "next/link"; export const C = () => <Link href="/agents">x</Link>;`,
      `export const C = () => <a href={url}>x</a>;`,
      `export const C = (props) => <a {...props} />;`,
      `export const C = () => <Button href="/agents" />;`,
      `export const C = () => <a href="/agents" target="_self">x</a>;`,
      `export const C = () => <a href="/agents" target={outside ? "_blank" : undefined}>x</a>;`,
      `export const C = () => <a href="/agents" target="_blank" {...rest}>x</a>;`,
      `export const C = () => <form action={save} />;`,
      `export const C = () => <button formAction={save} />;`,
      `const nav = useRouter(); nav.push("/agents");`,
      `const { replace } = useRouter();`,
      `useRouter().back();`,
      `router?.replace("/agents");`,
      `const router = useRouter(); export const C = () => <Button onClick={router.back} />;`,
      `const nav = useRouter(); export const C = () => <AuthUIProvider navigate={nav.push} />;`,
      `export const C = () => <AuthUIProvider replace={router?.replace} />;`,
      `const go = useRouter().forward;`,
      `const go = router.push.bind(router);`,
      `const router = useRouter(); const { push } = router;`,
      `window.location.assign("/agents");`,
      `window.location.href = "/agents";`,
      `window.open("/agents", "_self");`,
      `open("/agents", "_top");`,
      `window.history.back();`,
      `location.replace("/agents");`,
      `window.open(url, target);`,
      `import { redirect } from "next/navigation"; redirect("/agents");`,
      `showUndoToast(result, {});`,
      `const html = \`<a href="\${url}">x</a>\`;`,
    ];
    expect(moving.filter((code) => movingForms("form.tsx", code).length !== 1)).toEqual([]);
  });

  it("passes each form that keeps the frame where it is", () => {
    const staying = [
      `export const C = () => <AppRouteLink href="/agents">x</AppRouteLink>;`,
      `export const C = () => <a href="/agents" target="_blank">x</a>;`,
      `export const C = () => <a {...rest} href={url} target={"_blank"}>x</a>;`,
      `export const C = () => <a href="#part">x</a>;`,
      `export const C = () => <a href={\`#\${id}\`}>x</a>;`,
      `export const C = () => <a href="mailto:help@example.com">x</a>;`,
      `export const C = () => <form onSubmit={submit} />;`,
      `export const C = () => <link rel="stylesheet" href="/card.css" />;`,
      `export const C = () => <image href="/mark.png" />;`,
      `const router = useRouter(); router.refresh();`,
      `const router = useRouter(); const { refresh, prefetch } = router;`,
      `const router = useRouter(); export const C = () => <Button onClick={router.refresh} />;`,
      `export const C = () => <List rows={data.push} go={steps.forward} />;`,
      `rows.push(row); text.replace("a", "b");`,
      `window.location.reload();`,
      `entry.location = office;`,
      `tab.location.href = address;`,
      `window.history.replaceState(null, "", "?q=1");`,
      `window.open(url, "_blank", "noopener,noreferrer");`,
      `const html = \`<a href="\${url}" target="_blank">x</a>\`;`,
    ];
    expect(staying.filter((code) => movingForms("form.tsx", code).length !== 0)).toEqual([]);
  });
});
