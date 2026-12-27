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

/** Reads every string of a file that starts with one slash. No string is left out by its place. */
export function scanAddressShortNames(source, { names, occurrenceDetail }) {
  const rule = ADDRESS_SHORT_NAME_RULE;
  const counts = new Map();
  const findings = [];
  function read(node) {
    const [whole] = node.text.split("#", 1);
    const mark = whole.indexOf("?");
    const path = mark < 0 ? whole : whole.slice(0, mark);
    const report = (place, name) => findings.push({
      rule,
      file: source.fileName,
      line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
      detail: occurrenceDetail(counts, rule, `address ${place} names ${name}`),
      message: "Core writes one connector's name into an address, so read the address from the connector registry or the connector's declaration.",
    });
    const segments = path.split("/");
    segments.forEach((part, i) => names.has(part) && report(segments.slice(0, i + 1).join("/"), part));
    if (mark < 0) return;
    for (const pair of whole.slice(mark + 1).split("&")) {
      const equals = pair.indexOf("=");
      const value = pair.slice(equals + 1);
      if (equals >= 0 && names.has(value)) report(`${path}?${pair}`, value);
    }
  }
  function visit(node) {
    if (ts.isStringLiteral(node) && /^\/(?!\/)/.test(node.text)) read(node);
    ts.forEachChild(node, visit);
  }
  visit(source);
  return findings;
}
