import { episodeWriteLines, namesObjectsProvider, OBJECTS_INTEGRATION_ROAD, objectWriteLines } from "./conformance-rules.mjs";
import { stripComments } from "./strip-comments.mjs";

// ---------------------------------------------------------------------------
// cinatra#3821 — the core/extension border, connector side.
//
// A connector gives an agent its connection and its tools. It never creates an
// artifact, never claims an artifact type, never declares a produced type and
// never makes the application create an artifact on its behalf.
//   class 4 (manifest): `border.connector-declares-produces` (cinatra.produces
//     in package.json, or metadata.cinatra.produces in cinatra/oas.json) and
//     `border.connector-claims-artifact` (a cinatra.artifact block: objectTypes
//     is a claimed object type, ui a registered artifact display).
//   class 4 (manifest, cinatra#4529): `border.connector-requests-artifact-writing-port`
//     (cinatra.requestedHostPorts names a port of ARTIFACT_WRITING_HOST_PORTS,
//     derived from the SDK; the host grants a port only when the manifest
//     requests it, so a connector without the request cannot call it).
//   class 5 (source): `border.connector-creates-artifact`, one finding per
//     (file, road) whose comment-stripped text names a road of
//     ARTIFACT_CREATING_ROADS (derived from the SDK) as a whole token. Findings
//     on CONNECTOR_ARTIFACT_BORDER_FLOOR go to `known`; a floor entry of the
//     package with no matching finding is `border.connector-floor-stale`: the
//     SINGLE-PACKAGE run (`--package`) answers it with a NOTE that names the
//     entry (the connector's cure must be able to pass while the application's
//     pinned floor still holds it), and the FLEET reading over the materialized
//     tree (connector-artifact-border-fleet.test.mjs) FAILS on it, so the
//     application drops the entry in the change that moves its pin.
//   class 5 (source, cinatra#4529): `border.connector-writes-object`, one
//     finding per use of the objects provider's `saveObject` (the provider the
//     host serves as OBJECTS_INTEGRATION_ROAD) in a package whose source names
//     that provider. The road is no member of ARTIFACT_CREATING_ROADS: a
//     connector may name it to register an object type or a sync adapter. Uses
//     up to the number CONNECTOR_OBJECT_WRITE_FLOOR records for the file go to
//     `known`; a recorded number above the live one is stale, as above.
//     A call written as `<value>.addGraphitiEpisodeForObject(...)` or with `?.`,
//     not on `this` or `super`, is a finding of the same rule and is never
//     recorded. NEXT STAGE for this method: the name in quotes, the method cast,
//     assigned or destructured.
// All run for `cinatra.kind === "connector"` only.
//
// WHAT THESE RULES CANNOT SEE: a road id assembled at run time or passed in a
// variable; a road reached through another package the connector depends on;
// a creating road the application adds without declaring it in
// ARTIFACT_CREATING_ROADS; `saveObject` spelled at run time; and a writing port the SDK adds without declaring it
// in ARTIFACT_WRITING_HOST_PORTS.
// ---------------------------------------------------------------------------

// The SDK supplies a fixed list of literal roads. Advance one character
// after a rejected occurrence so overlapping occurrences still count.
export function firstRoadIndex(text, road) {
  const boundary = /[A-Za-z0-9_\-:/@]/;
  for (let at = 0; at <= text.length; ) {
    const index = text.indexOf(road, at);
    if (index < 0) return -1;
    if (!boundary.test(text.charAt(index - 1)) && !boundary.test(text.charAt(index + road.length))) return index;
    at = index + 1;
  }
  return -1;
}

/**
 * Class 5 — the connector's source, with the floor. Returns `{ findings, floored, stale }`: `findings` are the failing
 * `border.connector-creates-artifact` and `border.connector-writes-object`
 * findings outside the floors, `floored` the
 * ones on the floor (each carries its `floorKey`), and `stale` one
 * `border.connector-floor-stale` entry (with its `floorKey`) per floor entry of
 * this package that no finding matches. All three are empty for a package of
 * any other kind. The single-package run (`runConformanceGate`) answers a
 * `stale` entry with a note (`borderNotes`), never a failure; the fleet reading
 * over the materialized tree, which calls this function directly, fails on it.
 */
export function checkConnectorArtifactBorder(readText, pkg, rules, files, CONNECTOR_ARTIFACT_BORDER_FLOOR, CONNECTOR_OBJECT_WRITE_FLOOR) {
  const out = { findings: [], floored: [], stale: [] };
  if (pkg?.cinatra?.kind !== "connector") return out;
  const roads = rules.artifactCreatingRoads;
  const matchers = roads.map((road) => ({
    road,
    find: (text) => firstRoadIndex(text, road),
  }));
  const seenKeys = new Set();
  const sources = [];
  for (const rel of files) {
    let raw;
    let text;
    try {
      raw = readText(rel);
      text = stripComments(raw);
    } catch {
      continue;
    }
    sources.push({ rel, raw, text });
    for (const { road, find } of matchers) {
      const index = find(text);
      if (index < 0) continue;
      const line = text.slice(0, index).split("\n").length;
      const floorKey = `${pkg.name}:${rel}:${road}`;
      const finding = {
        rule: "border.connector-creates-artifact",
        file: rel,
        detail: `names the road "${road}" (first at line ${line}), by which the application creates an artifact — a connector gives an agent its connection and its tools and never makes the application create an artifact on its behalf.`,
      };
      if (Object.prototype.hasOwnProperty.call(CONNECTOR_ARTIFACT_BORDER_FLOOR, floorKey)) {
        seenKeys.add(floorKey);
        out.floored.push({ ...finding, floorKey, detail: `${finding.detail} Floored: ${CONNECTOR_ARTIFACT_BORDER_FLOOR[floorKey]}.` });
      } else {
        out.findings.push(finding);
      }
    }
  }
  const prefix = `${pkg.name}:`;
  for (const key of Object.keys(CONNECTOR_ARTIFACT_BORDER_FLOOR)) {
    if (!key.startsWith(prefix) || seenKeys.has(key)) continue;
    out.stale.push({
      rule: "border.connector-floor-stale",
      file: key.slice(prefix.length).split(":")[0],
      floorKey: key,
      detail: `the floor entry "${key}" matches no finding — remove it from CONNECTOR_ARTIFACT_BORDER_FLOOR (the floor only shrinks).`,
    });
  }
  addObjectWrites(pkg, sources, out, CONNECTOR_OBJECT_WRITE_FLOOR);
  return out;
}

/** cinatra#4529: the object writes of a connector through the objects provider, added to `out`. */
function addObjectWrites(pkg, sources, out, CONNECTOR_OBJECT_WRITE_FLOOR) {
  const live = new Map();
  if (sources.some(({ text }) => namesObjectsProvider(text))) {
    for (const { rel, raw } of sources) live.set(rel, objectWriteLines(rel, raw, `${pkg.name}: ${rel}`));
  }
  for (const [rel, lines] of live) {
    const floorKey = `${pkg.name}:${rel}`;
    const recorded = Object.prototype.hasOwnProperty.call(CONNECTOR_OBJECT_WRITE_FLOOR, floorKey) ? CONNECTOR_OBJECT_WRITE_FLOOR[floorKey] : 0;
    lines.forEach((line, i) => {
      const finding = {
        rule: "border.connector-writes-object",
        file: rel,
        detail: `writes an object through "${OBJECTS_INTEGRATION_ROAD}" (saveObject at line ${line}) — a connector gives an agent its connection and its tools; the agent's own step stores what it produced. Registering an object type or a sync adapter there is no write.`,
      };
      if (i < recorded) out.floored.push({ ...finding, floorKey, detail: `${finding.detail} Recorded in CONNECTOR_OBJECT_WRITE_FLOOR.` });
      else out.findings.push(finding);
    });
  }
  for (const { rel, raw } of sources) {
    if (!live.has(rel)) continue;
    for (const line of episodeWriteLines(rel, raw, `${pkg.name}: ${rel}`)) {
      out.findings.push({
        rule: "border.connector-writes-object",
        file: rel,
        detail: `writes a text into the knowledge graph through "${OBJECTS_INTEGRATION_ROAD}" (addGraphitiEpisodeForObject at line ${line}) — a connector gives an agent its connection and its tools; the agent's own step stores what it produced.`,
      });
    }
  }
  for (const [floorKey, recorded] of Object.entries(CONNECTOR_OBJECT_WRITE_FLOOR)) {
    if (!floorKey.startsWith(`${pkg.name}:`)) continue;
    const file = floorKey.slice(pkg.name.length + 1);
    const count = live.get(file)?.length ?? 0;
    if (count >= recorded) continue;
    out.stale.push({
      rule: "border.connector-floor-stale",
      file,
      floorKey,
      detail: `CONNECTOR_OBJECT_WRITE_FLOOR records ${recorded} object write(s) for "${floorKey}" and the file has ${count} — lower or remove the entry (the list only shrinks).`,
    });
  }
}

export function connectorBorderNotes(border) {
  return border.stale.map((s) => ({
    rule: s.rule,
    file: s.file,
    floorKey: s.floorKey,
    detail: `no use here; the application's floor drops the entry "${s.floorKey}" at its next pin of this connector (the floor only shrinks).`,
  }));
}
