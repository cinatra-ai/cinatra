// ---------------------------------------------------------------------------
// cinatra#3867 — the floor of the known older findings of connectors
// (CONNECTOR_KNOWN_FINDINGS_FLOOR, the node:fs and process.env bans).
//
// TWO RUNS, TWO ANSWERS FOR A LINE WITH NO FINDING:
//   - the SINGLE-PACKAGE run (`--package`, the reusable workflow in the
//     connector's own repository, at a PINNED commit of the application) reads
//     only the lines of its own package. A line of that package with no finding
//     is a NOTE ("cured here"), never a failure: the cure's own pull request
//     must be able to pass while the pinned list still holds the line.
//   - the FLEET run over the materialized tree
//     (`checkKnownFindingsFloorOverTree`, the root unit tier of the
//     application) FAILS on such a line, and on a floored package that is not
//     materialized: there the list's owner drops the line in the same change.
// ---------------------------------------------------------------------------

const KNOWN_FINDINGS_FLOOR_RULES = new Set(["fs-ban.direct-filesystem-access", "env-ban.direct-process-env-access"]);

/**
 * Route a package's findings through the floor. Returns `{ findings, floored,
 * cured }`: `findings` are the ones the floor does not hold, `floored` the ones
 * it holds (each with its `floorKey`), `cured` one note per line of THIS
 * package that no finding matches. Lines of other packages are not read. A
 * package of any other kind than connector gets no floor.
 */
export function applyConnectorKnownFindingsFloor(pkg, findings, CONNECTOR_KNOWN_FINDINGS_FLOOR) {
  const out = { findings: [], floored: [], cured: [] };
  if (pkg?.cinatra?.kind !== "connector") {
    out.findings = [...findings];
    return out;
  }
  const seenKeys = new Set();
  for (const f of findings) {
    const floorKey = `${pkg.name}:${f.file}:${f.rule}`;
    const hard = f.severity !== "advisory" && f.severity !== "info";
    if (hard && KNOWN_FINDINGS_FLOOR_RULES.has(f.rule) && Object.prototype.hasOwnProperty.call(CONNECTOR_KNOWN_FINDINGS_FLOOR, floorKey)) {
      seenKeys.add(floorKey);
      out.floored.push({ ...f, floorKey, detail: `${f.detail} Floored: ${CONNECTOR_KNOWN_FINDINGS_FLOOR[floorKey]}.` });
    } else {
      out.findings.push(f);
    }
  }
  const prefix = `${pkg.name}:`;
  for (const key of Object.keys(CONNECTOR_KNOWN_FINDINGS_FLOOR)) {
    if (!key.startsWith(prefix) || seenKeys.has(key)) continue;
    const rest = key.slice(prefix.length);
    const cut = rest.lastIndexOf(":");
    out.cured.push({
      rule: "floor.connector-known-finding-cured",
      file: rest.slice(0, cut),
      floorKey: key,
      detail: `cured here; the application's list drops the line "${key}" at its next pin (CONNECTOR_KNOWN_FINDINGS_FLOOR only shrinks).`,
    });
  }
  return out;
}

export function staleKnownFinding(note) {
  return {
    rule: "floor.connector-known-finding-stale",
    file: note.file,
    floorKey: note.floorKey,
    detail: `the floor line "${note.floorKey}" matches no finding in the materialized tree — remove it from CONNECTOR_KNOWN_FINDINGS_FLOOR (the floor only shrinks).`,
  };
}

/**
 * The key of a finding in the known-findings list: `rule::file`, and
 * `rule::file::item` when the rule names the crossing inside the file
 * (cinatra#5424), so that a recorded crossing never covers another one.
 */
export function findingKey(f) {
  return f.item === undefined ? `${f.rule}::${f.file}` : `${f.rule}::${f.file}::${f.item}`;
}

export function partitionAgainstBaseline(pkgName, findings, baseline, strict, BASELINE_REL) {
  const advisory = findings.filter((f) => f.severity === "advisory" || f.severity === "info");
  const hard = findings.filter((f) => !advisory.includes(f));
  const recorded = Object.prototype.hasOwnProperty.call(baseline, pkgName) ? baseline[pkgName] : {};
  const blocking = [];
  const known = [];
  const matched = new Set();
  for (const f of hard) {
    const key = findingKey(f);
    if (!strict && Object.prototype.hasOwnProperty.call(recorded, key)) {
      matched.add(key);
      known.push({ ...f, detail: `${f.detail} Recorded; removed by ${recorded[key]}.` });
    } else {
      blocking.push(f);
    }
  }
  if (!strict) {
    for (const key of Object.keys(recorded)) {
      if (matched.has(key)) continue;
      blocking.push({
        rule: "baseline.recorded-finding-gone",
        file: key.slice(key.indexOf("::") + 2).split("::")[0],
        detail: `the list ${BASELINE_REL} records "${key}" (${recorded[key]}) for this package, but the package no longer has that finding: remove the entry from the list (the list only shrinks).`,
      });
    }
  }
  return { blocking, known, advisory };
}
