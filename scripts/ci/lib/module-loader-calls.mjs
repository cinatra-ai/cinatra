/** Is this node a call of the CommonJS loader or of its `resolve`, as written? The loader is `require`
 *  or `module.require`; type wrappers and parentheses around a part change nothing. */
export function isModuleLoaderCall(node, { ts, unwrap }) {
  if (!ts.isCallExpression(node)) return false;
  const named = (n, name) => ts.isIdentifier(n) && n.text === name;
  const member = (n, name) => ts.isPropertyAccessExpression(n) && n.name.text === name;
  const callee = unwrap(node.expression);
  const loader = member(callee, "resolve") ? unwrap(callee.expression) : callee;
  return named(loader, "require") || (member(loader, "require") && named(unwrap(loader.expression), "module"));
}

/** The calls of the CommonJS loader in one parsed file. Only the written form counts: no name is
 *  followed to its declaration. A file that writes the name `createRequire` gives one `madeLoader`,
 *  which the rule refuses, because such a loader may start in another folder and take any name. */
export function moduleLoaderCalls({ sf, ts, unwrap }) {
  if (!/require/i.test(sf.text)) return [];
  const out = [];
  let made = false;
  const lineOf = (node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
  function visit(node) {
    if (!made && ts.isIdentifier(node) && node.text === "createRequire") {
      made = true;
      out.push({ madeLoader: true, line: lineOf(node) });
    }
    if (isModuleLoaderCall(node, { ts, unwrap })) {
      const address = unwrap(node.arguments[0]);
      if (address && ts.isStringLiteralLike(address)) {
        out.push({ specifier: address.text, line: lineOf(address), mode: ts.ModuleKind.CommonJS });
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return out;
}
