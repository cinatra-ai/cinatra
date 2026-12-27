/** Read literal CommonJS loads. The caller supplies the gate's single-file binding lookup.
 *  Every loader read here resolves from the importing file. `createRequire` with any base but
 *  `import.meta.url` gives a place with `unreadBase`, which the rule refuses as it stands. */
export function moduleLoaderCalls({ file, text, ts, singleFileChecker, unwrap }) {
  if (!/[rR]equire/.test(text)) return [];
  const { sf, checker } = singleFileChecker(file, text);
  const declarations = (id) => checker.getSymbolAtLocation(id)?.declarations ?? [];
  const member = (node, name) => ts.isPropertyAccessExpression(node) && node.name.text === name;
  const literal = (node) => node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node));

  // Follow the binding at the use, so a parameter can shadow an import.
  function isCreateRequire(expression) {
    const name = "createRequire";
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
    return specifier === "module" || specifier === "node:module";
  }

  const isImportMetaUrl = (node) => {
    if (!node || !member(node, "url")) return false;
    const base = unwrap(node.expression);
    return ts.isMetaProperty(base) && base.keywordToken === ts.SyntaxKind.ImportKeyword;
  };

  const isCreatedLoader = (node) =>
    Boolean(node) && ts.isCallExpression(node) && isCreateRequire(node.expression) && isImportMetaUrl(unwrap(node.arguments[0]));

  function isLoader(node) {
    if (member(node, "require")) {
      const owner = unwrap(node.expression);
      return ts.isIdentifier(owner) && owner.text === "module" && !declarations(owner).length;
    }
    if (!ts.isIdentifier(node)) return isCreatedLoader(node);
    const bindings = declarations(node);
    if (node.text === "require" && bindings.every((decl) => ts.getCombinedModifierFlags(decl) & ts.ModifierFlags.Ambient)) return true;
    const [decl] = bindings;
    return Boolean(decl) && ts.isVariableDeclaration(decl) && ts.isVariableDeclarationList(decl.parent) &&
      Boolean(decl.parent.flags & ts.NodeFlags.Const) && isCreatedLoader(unwrap(decl.initializer));
  }

  const out = [];
  const lineOf = (node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
  function visit(node) {
    if (ts.isCallExpression(node)) {
      const callee = unwrap(node.expression);
      const address = unwrap(node.arguments[0]);
      if (isCreateRequire(callee)) {
        if (!isImportMetaUrl(address)) out.push({ unreadBase: true, line: lineOf(node) });
      } else if (literal(address) && isLoader(member(callee, "resolve") ? unwrap(callee.expression) : callee)) {
        out.push({ specifier: address.text, line: lineOf(address), mode: ts.ModuleKind.CommonJS });
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return out;
}
