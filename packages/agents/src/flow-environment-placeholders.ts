/**
 * cinatra#5062: the one environment placeholder a flow may carry.
 *
 * The flow service (docker/wayflow/agent_loader.py, `_substitute_placeholders`)
 * fills `{{CINATRA_BASE_URL}}` from its environment and refuses a flow that
 * carries any other `{{UPPER_CASE}}` placeholder: a flow is data that comes
 * with an extension and must not read that service's environment. The host
 * refuses the same flows first, so a refused flow is never imported, installed
 * or published. The form below is the loader's form, character for character.
 * Lower-case and spaced `{{ name }}` forms are template inputs the flow engine
 * renders itself; they never match.
 */

export const ALLOWED_FLOW_ENVIRONMENT_PLACEHOLDER = "CINATRA_BASE_URL";

const ENVIRONMENT_PLACEHOLDER_FORM = /\{\{([A-Z_][A-Z0-9_]*)\}\}/g;

/**
 * The environment placeholder names other than the base URL that `text`
 * carries, each once, in order of first appearance.
 */
export function findRefusedEnvironmentPlaceholders(text: string): string[] {
  const refused = new Set<string>();
  for (const match of text.matchAll(ENVIRONMENT_PLACEHOLDER_FORM)) {
    const name = match[1];
    if (name && name !== ALLOWED_FLOW_ENVIRONMENT_PLACEHOLDER) refused.add(name);
  }
  return [...refused];
}

/**
 * The refused names in a parsed flow document, its keys included. The
 * document is read as JSON text, so a name written with a JSON escape in the
 * file is read in its decoded form (stricter than the loader, which reads the
 * raw text).
 */
export function findRefusedEnvironmentPlaceholdersInDocument(document: unknown): string[] {
  const text: string | undefined = JSON.stringify(document);
  return typeof text === "string" ? findRefusedEnvironmentPlaceholders(text) : [];
}

/** A refusal names at most this many placeholders, then the count of the rest (as the loader does). */
const MAX_LISTED_NAMES = 10;

/** The refusal sentence; it names the flow and the placeholders, never a value. */
export function describeRefusedEnvironmentPlaceholders(flowLabel: string, names: string[]): string {
  let listed = names.slice(0, MAX_LISTED_NAMES).map((name) => `{{${name}}}`).join(", ");
  if (names.length > MAX_LISTED_NAMES) listed += ` and ${names.length - MAX_LISTED_NAMES} more`;
  return (
    `${flowLabel}: the flow carries ${listed}; the only environment placeholder a flow may ` +
    `carry is {{${ALLOWED_FLOW_ENVIRONMENT_PLACEHOLDER}}} (cinatra#5062). The flow service ` +
    `refuses to load it. Remove the placeholder, or pass the value as a flow input.`
  );
}
