import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// The compiler takes a containing file even when the loader starts in a directory.
function containingFile(path) {
  return path.endsWith("/") ? join(path, "index.js") : path;
}

/** Read literal CommonJS loads. The caller supplies the gate's single-file binding lookup. */
export function moduleLoaderCalls({ file, text, root, ts, singleFileChecker, unwrap }) {
  if (!/[rR]equire/.test(text)) return [];
  const { sf, checker } = singleFileChecker(file, text);
  const importer = join(root, file);
  const declarations = (id) => checker.getSymbolAtLocation(id)?.declarations ?? [];
  const member = (node, name) => ts.isPropertyAccessExpression(node) && node.name.text === name;
  const literal = (node) => node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node));

  // Follow the binding at the use, so a parameter can shadow an import.
  function builtin(expression, source, name) {
    const callee = unwrap(expression);
    const whole = member(callee, name);
    const id = whole ? unwrap(callee.expression) : callee;
    if (!ts.isIdentifier(id)) return false;
    const [decl] = declarations(id);
    if (!decl) return false;
    let clause;
    if (whole && ts.isNamespaceImport(decl)) clause = decl.parent;
    else if (whole && ts.isImportClause(decl)) clause = decl;
    else if (!whole && ts.isImportSpecifier(decl) && !decl.isTypeOnly && (decl.propertyName ?? decl.name).text === name) {
      clause = decl.parent.parent;
    }
    if (!clause || clause.isTypeOnly) return false;
    const specifier = clause.parent.moduleSpecifier.text;
    return specifier === source || specifier === `node:${source}`;
  }

  function globalName(node, name) {
    return ts.isIdentifier(node) && node.text === name && !declarations(node).length;
  }

  function meta(node, name) {
    if (!member(node, name)) return false;
    const base = unwrap(node.expression);
    return ts.isMetaProperty(base) && base.keywordToken === ts.SyntaxKind.ImportKeyword && base.name.text === "meta";
  }

  function cwdPath(node) {
    if (!node || !ts.isCallExpression(node) || node.arguments.length < 2) return;
    const callee = unwrap(node.expression);
    const operation = builtin(callee, "path", "join") ? join : builtin(callee, "path", "resolve") ? resolve : undefined;
    if (!operation) return;
    const [cwd, ...parts] = node.arguments.map(unwrap);
    if (!ts.isCallExpression(cwd) || cwd.arguments.length) return;
    const method = unwrap(cwd.expression);
    if (!member(method, "cwd") || !globalName(unwrap(method.expression), "process") || !parts.every(literal)) return;
    const path = operation(root, ...parts.map((part) => part.text));
    // resolve drops a final slash.
    return parts.at(-1).text.endsWith("/") ? join(path, "index.js") : containingFile(path);
  }

  function baseFile(base) {
    if (!base) return;
    if (meta(base, "url") || meta(base, "filename") || globalName(base, "__filename")) return importer;
    const href = member(base, "href");
    const value = href ? unwrap(base.expression) : base;
    if (ts.isNewExpression(value) && globalName(unwrap(value.expression), "URL") && value.arguments?.length === 2) {
      const [address, origin] = value.arguments.map(unwrap);
      if (!literal(address) || !meta(origin, "url")) return;
      try {
        return containingFile(fileURLToPath(new URL(address.text, pathToFileURL(importer))));
      } catch {
        return undefined; // Invalid or non-file URL.
      }
    }
    if (ts.isCallExpression(value) && builtin(value.expression, "url", "pathToFileURL") && value.arguments.length === 1) {
      return cwdPath(unwrap(value.arguments[0]));
    }
    if (!href) return cwdPath(value);
  }

  function createdLoader(node) {
    if (node && ts.isCallExpression(node) && builtin(node.expression, "module", "createRequire")) {
      return baseFile(unwrap(node.arguments[0]));
    }
  }

  function loaderFile(node) {
    if (member(node, "require") && globalName(unwrap(node.expression), "module")) return importer;
    if (!ts.isIdentifier(node)) return createdLoader(node);
    const bindings = declarations(node);
    if (node.text === "require" && bindings.every((decl) => ts.getCombinedModifierFlags(decl) & ts.ModifierFlags.Ambient)) {
      return importer;
    }
    const [decl] = bindings;
    if (decl && ts.isVariableDeclaration(decl) && ts.isVariableDeclarationList(decl.parent) && (decl.parent.flags & ts.NodeFlags.Const)) {
      return createdLoader(unwrap(decl.initializer));
    }
  }

  const out = [];
  function visit(node) {
    if (ts.isCallExpression(node)) {
      const address = unwrap(node.arguments[0]);
      if (literal(address)) {
        const callee = unwrap(node.expression);
        const containingFile = loaderFile(member(callee, "resolve") ? unwrap(callee.expression) : callee);
        if (containingFile) out.push({
          specifier: address.text,
          line: sf.getLineAndCharacterOfPosition(address.getStart(sf)).line + 1,
          mode: ts.ModuleKind.CommonJS,
          containingFile,
        });
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return out;
}
