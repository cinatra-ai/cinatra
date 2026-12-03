// THE TEMPLATE-HEAD READING (cinatra#5490): the fixed head of a name core builds at run time.
//
// src/lib/__tests__/extension-border-tool-names.test.ts reads with it, in its prefix reading, the
// head of every template with a substitution in the files the core/extension border gate's
// literal readers read, and judges each head by the gate's `isExtensionToolNamePrefix`. Which
// files are read (the gate's exclusions) is decided by the caller.

import ts from "typescript";

function scriptKindOf(file) {
  if (/\.tsx$/.test(file)) return ts.ScriptKind.TSX;
  if (/\.jsx$/.test(file)) return ts.ScriptKind.JSX;
  if (/\.[mc]?js$/.test(file)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

/** The head text of every template with a substitution in one file, tagged or not (`acme_` of
 *  `` `acme_${verb}` ``), as `{ value, line }`, parsed with `typescript`'s `createSourceFile`. An
 *  empty head (`` `${a}_${b}` ``) and the fixed parts after a substitution are not read. A string
 *  literal of a `+` chain (`"acme_" + verb`) is not read here: it is a whole string token of the
 *  gate's `exactStringLiterals`. */
export function templateHeads({ file, text }) {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false, scriptKindOf(file));
  const out = [];
  const visit = (n) => {
    if (ts.isTemplateExpression(n) && n.head.text) {
      out.push({ value: n.head.text, line: sf.getLineAndCharacterOfPosition(n.head.getStart(sf)).line + 1 });
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}
