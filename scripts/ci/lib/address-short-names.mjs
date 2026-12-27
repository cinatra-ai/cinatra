// cinatra#7772. One connector's short name written into an address in core.
import typescript from "typescript";

const ts = typescript;

export const ADDRESS_SHORT_NAME_RULE = "connector-short-name-in-core-address";

/** The names a connector declares for itself. Only the manifest's `cinatra.kind` makes a package a
 *  connector, and only these three manifest fields give a name. A package name gives none. */
export function connectorDeclaredNames(manifests) {
  const names = new Set();
  for (const manifest of manifests.values()) {
    const declared = manifest?.cinatra;
    if (declared?.kind !== "connector") continue;
    for (const name of [declared.slug, declared.llmProvider?.provider, declared.connectionKeys].flat()) {
      if (typeof name === "string" && name) names.add(name);
    }
  }
  return names;
}

/** The text of a string or a template, also as a type. `${…}` stands for a substitution, so a part that
 *  touches one is a longer part and no name. */
export function writtenText(node) {
  if (ts.isStringLiteralLike(node)) return node.text;
  if (!ts.isTemplateExpression(node) && !ts.isTemplateLiteralTypeNode(node)) return null;
  return node.head.text + node.templateSpans.map((span) => "${…}" + span.literal.text).join("");
}

/** Reads every string and template of a file that starts with one slash, in any place. */
export function scanAddressShortNames(source, { names, occurrenceDetail }) {
  const rule = ADDRESS_SHORT_NAME_RULE;
  const counts = new Map();
  const findings = [];
  function read(node, text) {
    const [whole] = text.split("#", 1);
    const mark = whole.indexOf("?");
    const path = mark < 0 ? whole : whole.slice(0, mark);
    const pairs = mark < 0 ? [] : whole.slice(mark + 1).split("&").filter((pair) => pair.includes("="));
    const parts = [...path.split("/"), ...pairs.map((pair) => pair.slice(pair.indexOf("=") + 1))];
    // The detail holds the complete text, so another address of the same connector is another place.
    for (const name of new Set(parts.filter((part) => names.has(part)))) {
      findings.push({
        rule,
        file: source.fileName,
        line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
        detail: occurrenceDetail(counts, rule, `address ${text} names ${name}`),
        message: "Core writes one connector's name into an address, so read the address from the connector registry or the connector's declaration.",
      });
    }
  }
  function visit(node) {
    const text = writtenText(node);
    if (text !== null && /^\/(?!\/)/.test(text)) read(node, text);
    ts.forEachChild(node, visit);
  }
  visit(source);
  return findings;
}
