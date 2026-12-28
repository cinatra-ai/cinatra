/** The calls of the CommonJS loader in one parsed file. Only the written form counts: no name is
 *  followed to its declaration. A file that writes the name `createRequire` gives one `madeLoader`,
 *  which the rule refuses, because such a loader may start in another folder and take any name. */
export function moduleLoaderCalls({ sf, ts, unwrap }) {
  if (!/require/i.test(sf.text)) return [];
  const named = (node, name) => ts.isIdentifier(node) && node.text === name;
  const member = (node, name) => ts.isPropertyAccessExpression(node) && node.name.text === name;
  const isLoader = (node) =>
    named(node, "require") || (member(node, "require") && named(unwrap(node.expression), "module"));

  const out = [];
  let made = false;
  const lineOf = (node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
  function visit(node) {
    if (!made && named(node, "createRequire")) {
      made = true;
      out.push({ madeLoader: true, line: lineOf(node) });
    }
    if (ts.isCallExpression(node)) {
      const callee = unwrap(node.expression);
      const address = unwrap(node.arguments[0]);
      if (address && ts.isStringLiteralLike(address) && isLoader(member(callee, "resolve") ? unwrap(callee.expression) : callee)) {
        out.push({ specifier: address.text, line: lineOf(address), mode: ts.ModuleKind.CommonJS });
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return out;
}
