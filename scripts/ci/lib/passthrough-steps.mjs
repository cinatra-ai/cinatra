// The passthrough steps of a flow (cinatra#5354): which ApiNode calls the passthrough route and
// how its `data` is read. Shared by the pin-advance host-tool check
// (scripts/ci/pin-advance-host-tools.mjs) and the core/extension border check
// (scripts/ci/core-extension-border-gate.mjs), so the border check reads flows without loading
// the pin-advance check's route counter.

const PASSTHROUGH_PATH = "/api/agents/passthrough";

/**
 * The URL up to its first `?` or `#`, without trailing slashes: the reading the
 * validator applies to the model bridge route (urlPathOf in
 * packages/agents/src/validate-oas-runtime-invariants.ts). Plain index work.
 */
function urlPathOf(url) {
  const query = url.indexOf("?");
  const fragment = url.indexOf("#");
  let end = url.length;
  if (query !== -1) end = query;
  if (fragment !== -1 && fragment < end) end = fragment;
  while (end > 0 && url.charCodeAt(end - 1) === 47) end -= 1;
  return url.slice(0, end);
}

/**
 * A step calls the passthrough when its URL's path, without the query, the
 * fragment and the trailing slashes, ends at the route path. The base before
 * the path (the `{{CINATRA_BASE_URL}}` template, an absolute address, or none)
 * is not read. A route whose path only continues past the route path
 * (`/api/agents/passthrough/status`, `/api/agents/passthrough-other`) is another
 * route, and so is a URL that names the route path only inside its query.
 */
export function isPassthroughUrl(url) {
  return typeof url === "string" && urlPathOf(url.trim()).endsWith(PASSTHROUGH_PATH);
}

/**
 * A step's `data` block as the product reads it (collectArtifactMaterializeNodesFromOasDocument
 * in packages/agents/src/artifact-binding.ts): an object as it is, a string that
 * parses once to a JSON object as that object, anything else is no object.
 */
export function readStepData(data) {
  if (data && typeof data === "object" && !Array.isArray(data)) return { data };
  if (typeof data === "string") {
    try {
      const parsed = JSON.parse(data);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return { data: parsed };
    } catch {
      // not JSON: handled as text below
    }
    return { data: null, text: true };
  }
  return { data: null, text: false };
}

/**
 * Every passthrough ApiNode of a flow with its `data` as the product reads it
 * (readStepData): `{ nodeId, data }`; `{ nodeId, data: null, unreadable }` when
 * `data` is text that is not a JSON object; `{ nodeId, data: null }` when there
 * is no `data` object or text. The same nodes as
 * collectPassthroughHostTools, without its deduplication. The border check reads
 * the shape values of the flows with it (cinatra#5354).
 */
export function collectPassthroughSteps(flow) {
  const steps = [];
  const walk = (value) => {
    if (Array.isArray(value)) {
      for (const v of value) walk(v);
      return;
    }
    if (!value || typeof value !== "object") return;
    if (value.component_type === "ApiNode" && isPassthroughUrl(value.url)) {
      const nodeId = typeof value.id === "string" && value.id ? value.id : String(value.name ?? "(no id)");
      const reading = readStepData(value.data);
      if (reading.data) steps.push({ nodeId, data: reading.data });
      else if (reading.text) steps.push({ nodeId, data: null, unreadable: "data is text that is not a JSON object" });
      else steps.push({ nodeId, data: null });
    }
    for (const v of Object.values(value)) walk(v);
  };
  walk(flow);
  return steps;
}
