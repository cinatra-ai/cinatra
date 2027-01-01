// The rules on what a connector's source does with artifacts and objects (cinatra#3821,
// cinatra#4529, moved here by cinatra#7012). They refuse in the gate of the
// repositories only; an installation does not run them (cinatra#7013). The rules on a connector's manifest are `checkConnectorManifestBorder`.

import { CONNECTOR_SOURCE_RULES, OBJECTS_INTEGRATION_ROAD, episodeWriteLines, namesObjectsProvider, objectWriteLines } from "./conformance-rules.mjs";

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

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Class 5 — the connector's source, with the floors. `files` are the source files that are read,
 * `readText(rel)` gives the text of one and `stripComments(text)` takes the comments out of it.
 * `floors` are the recorded lists of the caller: `roads` (`<package>:<file>:<road>` to its reason)
 * and `objectWrites` (`<package>:<file>` to a number). Returns `{ findings, floored, stale }`:
 * `findings` are the failing findings outside the floors, `floored` the ones on a floor (each
 * carries its `floorKey`), and `stale` one entry (with its `floorKey`) per floor entry of this
 * package that no finding matches. All three are empty for a package of any other kind. A file
 * that cannot be read is left out.
 */
export function connectorArtifactBorder(pkg, files, readText, stripComments, rules, floors) {
  const out = { findings: [], floored: [], stale: [] };
  if (pkg?.cinatra?.kind !== "connector") return out;
  const roads = rules.artifactCreatingRoads;
  const boundary = "A-Za-z0-9_\\-:/@";
  const matchers = roads.map((road) => ({
    road,
    re: new RegExp(`(?<![${boundary}])${escapeRegExp(road)}(?![${boundary}])`),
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
    for (const { road, re } of matchers) {
      const m = re.exec(text);
      if (!m) continue;
      const line = text.slice(0, m.index).split("\n").length;
      const floorKey = `${pkg.name}:${rel}:${road}`;
      const finding = {
        rule: CONNECTOR_SOURCE_RULES.createsArtifact,
        file: rel,
        detail: `names the road "${road}" (first at line ${line}), by which the application creates an artifact — a connector gives an agent its connection and its tools and never makes the application create an artifact on its behalf.`,
      };
      if (Object.prototype.hasOwnProperty.call(floors.roads, floorKey)) {
        seenKeys.add(floorKey);
        out.floored.push({ ...finding, floorKey, detail: `${finding.detail} Floored: ${floors.roads[floorKey]}.` });
      } else {
        out.findings.push(finding);
      }
    }
  }
  const prefix = `${pkg.name}:`;
  for (const key of Object.keys(floors.roads)) {
    if (!key.startsWith(prefix) || seenKeys.has(key)) continue;
    out.stale.push({
      rule: CONNECTOR_SOURCE_RULES.floorStale,
      file: key.slice(prefix.length).split(":")[0],
      floorKey: key,
      detail: `the floor entry "${key}" matches no finding — remove it from CONNECTOR_ARTIFACT_BORDER_FLOOR (the floor only shrinks).`,
    });
  }
  addObjectWrites(pkg, sources, out, floors.objectWrites);
  return out;
}

/** cinatra#4529: the object writes of a connector through the objects provider, added to `out`. */
function addObjectWrites(pkg, sources, out, recordedWrites) {
  const live = new Map();
  if (sources.some(({ text }) => namesObjectsProvider(text))) {
    for (const { rel, raw } of sources) live.set(rel, objectWriteLines(rel, raw, `${pkg.name}: ${rel}`));
  }
  for (const [rel, lines] of live) {
    const floorKey = `${pkg.name}:${rel}`;
    const recorded = Object.prototype.hasOwnProperty.call(recordedWrites, floorKey) ? recordedWrites[floorKey] : 0;
    lines.forEach((line, i) => {
      const finding = {
        rule: CONNECTOR_SOURCE_RULES.writesObject,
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
        rule: CONNECTOR_SOURCE_RULES.writesObject,
        file: rel,
        detail: `writes a text into the knowledge graph through "${OBJECTS_INTEGRATION_ROAD}" (addGraphitiEpisodeForObject at line ${line}) — a connector gives an agent its connection and its tools; the agent's own step stores what it produced.`,
      });
    }
  }
  for (const [floorKey, recorded] of Object.entries(recordedWrites)) {
    if (!floorKey.startsWith(`${pkg.name}:`)) continue;
    const file = floorKey.slice(pkg.name.length + 1);
    const count = live.get(file)?.length ?? 0;
    if (count >= recorded) continue;
    out.stale.push({
      rule: CONNECTOR_SOURCE_RULES.floorStale,
      file,
      floorKey,
      detail: `CONNECTOR_OBJECT_WRITE_FLOOR records ${recorded} object write(s) for "${floorKey}" and the file has ${count} — lower or remove the entry (the list only shrinks).`,
    });
  }
}
