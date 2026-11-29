// Produced-artifact dependency gate (cinatra#2537) — unit tests.
// Zero-dep (node:test) to match the gate (a .mjs gate can't import .ts deps).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  FINDING_CLASSES,
  collectProducesEdges,
  declaredDependencyMap,
  readArtifactClaimIds,
  classifyEdge,
  diffAgainstBaseline,
  isClassBootstrap,
  classGrowth,
  discoverExtensionDirs,
  collectConsumedTools,
  CONSUME_REQUIREMENTS,
} from "../extension-produces-deps-gate.mjs";

const GATE_SCRIPT = fileURLToPath(new URL("../extension-produces-deps-gate.mjs", import.meta.url));
const REPO_ROOT_FOR_TESTS = fileURLToPath(new URL("../../../", import.meta.url));
const require = createRequire(import.meta.url);

// ---------------------------------------------------------------------------
// collectProducesEdges
// ---------------------------------------------------------------------------

test("collectProducesEdges reads produces from BOTH package.json and the OAS metadata block", () => {
  const { edges, malformed } = collectProducesEdges({
    packageJson: { cinatra: { produces: [{ extension: "@cinatra-ai/blog-post-artifact" }] } },
    oasJson: {
      metadata: {
        cinatra: {
          produces: [{ extension: "@cinatra-ai/blog-post-artifact" }, { extension: "@cinatra-ai/other-artifact" }],
        },
      },
    },
  });
  assert.deepEqual(malformed, []);
  assert.deepEqual(
    edges.map((e) => `${e.source}:${e.field}:${e.extension}`),
    [
      "package.json:produces:@cinatra-ai/blog-post-artifact",
      "cinatra/oas.json:produces:@cinatra-ai/blog-post-artifact",
      "cinatra/oas.json:produces:@cinatra-ai/other-artifact",
    ],
  );
});

test("collectProducesEdges carries objectTypeId through and rejects a malformed one", () => {
  const ok = collectProducesEdges({
    packageJson: {
      cinatra: { produces: [{ extension: "@cinatra-ai/email-artifacts", objectTypeId: "@cinatra-ai/email:body" }] },
    },
    oasJson: null,
  });
  assert.deepEqual(ok.malformed, []);
  assert.equal(ok.edges[0].objectTypeId, "@cinatra-ai/email:body");

  const bad = collectProducesEdges({
    packageJson: { cinatra: { produces: [{ extension: "@cinatra-ai/x", objectTypeId: "not-a-namespaced-id" }] } },
    oasJson: null,
  });
  assert.equal(bad.edges.length, 0);
  assert.equal(bad.malformed.length, 1);
  assert.match(bad.malformed[0], /objectTypeId must be a namespaced object type id/);
});

test("collectProducesEdges skips the consumed-PRIMITIVE shape but reads a consumed-EXTENSION shape", () => {
  const { edges, malformed } = collectProducesEdges({
    packageJson: {
      cinatra: {
        consumes: [
          { primitive: "blog_post_publish_linkedin_start", requirement: "required" },
          { extension: "@cinatra-ai/some-artifact" },
        ],
      },
    },
    oasJson: null,
  });
  assert.deepEqual(malformed, []);
  assert.deepEqual(
    edges.map((e) => `${e.field}:${e.extension}`),
    ["consumes:@cinatra-ai/some-artifact"],
  );
});

test("collectProducesEdges reads a primitive consumes entry as a PRIMITIVE even with an incidental extension key", () => {
  // The SDK consumes parser TOLERATES extra keys, so a valid primitive entry
  // may carry one. It must not become a produced-artifact edge.
  const { edges, malformed } = collectProducesEdges({
    packageJson: {
      cinatra: {
        consumes: [{ primitive: "artifact_authoring_emit", requirement: "required", extension: "@cinatra-ai/x" }],
      },
    },
    oasJson: null,
  });
  assert.deepEqual(malformed, []);
  assert.deepEqual(edges, []);
});

test("collectProducesEdges has NO primitive shape in produces — an entry with no extension is malformed there", () => {
  const { edges, malformed } = collectProducesEdges({
    packageJson: { cinatra: { produces: [{ primitive: "artifact_authoring_emit" }] } },
    oasJson: null,
  });
  assert.deepEqual(edges, []);
  assert.equal(malformed.length, 1);
  assert.match(malformed[0], /cinatra\.produces\[0\] declares no `extension`/);
  // The "and no consumed `primitive`" clause is consumes-only — produces has no
  // primitive shape to offer as an alternative.
  assert.doesNotMatch(malformed[0], /and no consumed `primitive`/);
});

test("collectProducesEdges FAILS CLOSED on shapes it cannot read", () => {
  const notArray = collectProducesEdges({ packageJson: { cinatra: { produces: "nope" } }, oasJson: null });
  assert.equal(notArray.edges.length, 0);
  assert.match(notArray.malformed[0], /cinatra\.produces must be an array/);

  // An EXPLICIT null is malformed, not "none" — treating it as absent would let
  // a null-ed block hide every edge it used to carry.
  const explicitNull = collectProducesEdges({ packageJson: { cinatra: { produces: null } }, oasJson: null });
  assert.equal(explicitNull.edges.length, 0);
  assert.match(explicitNull.malformed[0], /cinatra\.produces must be an array — spell "none" as \[\] \(got null\)/);

  const notObject = collectProducesEdges({ packageJson: { cinatra: { produces: ["@cinatra-ai/x"] } }, oasJson: null });
  assert.match(notObject.malformed[0], /cinatra\.produces\[0\] must be an object/);

  const noExtension = collectProducesEdges({ packageJson: { cinatra: { consumes: [{ nope: 1 }] } }, oasJson: null });
  assert.match(noExtension.malformed[0], /declares no `extension` and no consumed `primitive`/);

  const emptyExtension = collectProducesEdges({ packageJson: { cinatra: { produces: [{ extension: "" }] } }, oasJson: null });
  assert.match(emptyExtension.malformed[0], /extension must be a non-empty string/);
});

test("collectProducesEdges is quiet on a manifest with no cinatra block at all", () => {
  assert.deepEqual(collectProducesEdges({ packageJson: { name: "x" }, oasJson: null }), { edges: [], malformed: [] });
  assert.deepEqual(collectProducesEdges({ packageJson: null, oasJson: null }), { edges: [], malformed: [] });
});

// ---------------------------------------------------------------------------
// declaredDependencyMap / readArtifactClaimIds
// ---------------------------------------------------------------------------

test("declaredDependencyMap keys valid entries and tolerates junk without throwing", () => {
  const map = declaredDependencyMap({
    cinatra: {
      dependencies: [
        { packageName: "@cinatra-ai/a", requirement: "required" },
        null,
        { noPackageName: true },
        { packageName: "@cinatra-ai/a", requirement: "optional" }, // duplicate: first wins
      ],
    },
  });
  assert.equal(map.size, 1);
  assert.equal(map.get("@cinatra-ai/a").requirement, "required");
});

test("declaredDependencyMap treats a malformed dependencies block as declaring nothing", () => {
  assert.equal(declaredDependencyMap({ cinatra: { dependencies: "nope" } }).size, 0);
  assert.equal(declaredDependencyMap({ cinatra: {} }).size, 0);
  assert.equal(declaredDependencyMap(undefined).size, 0);
});

test("readArtifactClaimIds collects only well-formed namespaced claim ids", () => {
  const ids = readArtifactClaimIds({
    cinatra: {
      artifact: {
        objectTypes: [
          { type: "@cinatra-ai/text-artifact:artifact" },
          { type: "garbage" },
          { type: 42 },
          null,
        ],
      },
    },
  });
  assert.deepEqual([...ids], ["@cinatra-ai/text-artifact:artifact"]);
  assert.equal(readArtifactClaimIds({ cinatra: { artifact: {} } }).size, 0);
});

// ---------------------------------------------------------------------------
// classifyEdge — the mirrored publish/install contract
// ---------------------------------------------------------------------------

const artifactCatalog = (name, claims = []) =>
  new Map([[name, { kind: "artifact", claimIds: new Set(claims) }]]);

const requiredDep = (name) =>
  new Map([[name, { packageName: name, edgeType: "runtime", requirement: "required", kind: "artifact" }]]);

test("classifyEdge is clean for a produced artifact declared as a required artifact dependency", () => {
  const verdict = classifyEdge({
    edge: { field: "produces", source: "package.json", extension: "@cinatra-ai/blog-post-artifact" },
    declared: requiredDep("@cinatra-ai/blog-post-artifact"),
    catalog: artifactCatalog("@cinatra-ai/blog-post-artifact"),
  });
  assert.equal(verdict.undeclared, null);
  assert.equal(verdict.unresolved, null);
});

test("classifyEdge flags a produced artifact absent from cinatra.dependencies (the #2537 class)", () => {
  const verdict = classifyEdge({
    edge: { field: "produces", source: "package.json", extension: "@cinatra-ai/blog-post-artifact" },
    declared: new Map(),
    catalog: artifactCatalog("@cinatra-ai/blog-post-artifact"),
  });
  assert.equal(verdict.unresolved, null);
  assert.equal(verdict.undeclared.key, "@cinatra-ai/blog-post-artifact");
  assert.match(verdict.undeclared.reason, /not declared in cinatra\.dependencies/);
});

// The three ways an edge can be DECLARED yet still not be an install-closure
// member — byte-mirroring the runtime `requiredArtifactDependencies` predicate
// (kind === "artifact" && requirement === "required" && edgeType !== "peer").
const notClosureMember = [
  ["a NON-required requirement", { edgeType: "runtime", requirement: "optional", kind: "artifact" }, /requirement:"optional"/],
  ["a peer edgeType", { edgeType: "peer", requirement: "required", kind: "artifact" }, /edgeType:"peer"/],
  ["a non-artifact kind", { edgeType: "runtime", requirement: "required", kind: "connector" }, /kind:"connector"/],
  // The one codex caught: `kind` is NOT optional to the runtime predicate — an
  // edge omitting it is not a closure member and BLOCKS at publish/install.
  ["an OMITTED kind", { edgeType: "runtime", requirement: "required" }, /kind:null.*OMITTED kind/s],
];

for (const [label, edgeFields, expected] of notClosureMember) {
  test(`classifyEdge flags a produced artifact declared with ${label}`, () => {
    const verdict = classifyEdge({
      edge: { field: "produces", source: "package.json", extension: "@cinatra-ai/a" },
      declared: new Map([["@cinatra-ai/a", { packageName: "@cinatra-ai/a", ...edgeFields }]]),
      catalog: artifactCatalog("@cinatra-ai/a"),
    });
    assert.ok(verdict.undeclared, `expected a finding for ${label}`);
    assert.match(verdict.undeclared.reason, expected);
    assert.equal(verdict.undeclared.key, "@cinatra-ai/a");
  });
}

test("classifyEdge accepts an install-time (non-peer) required artifact edge", () => {
  const verdict = classifyEdge({
    edge: { field: "produces", source: "package.json", extension: "@cinatra-ai/a" },
    declared: new Map([
      ["@cinatra-ai/a", { packageName: "@cinatra-ai/a", edgeType: "install-time", requirement: "required", kind: "artifact" }],
    ]),
    catalog: artifactCatalog("@cinatra-ai/a"),
  });
  assert.equal(verdict.undeclared, null);
});

test("classifyEdge flags a target absent from the catalog — the retired-extension trap", () => {
  // Declaring a RETIRED extension as a required dependency satisfies class 1
  // while shipping something that can never install: only class 2 sees it.
  const verdict = classifyEdge({
    edge: { field: "produces", source: "package.json", extension: "@cinatra-ai/default-artifact" },
    declared: requiredDep("@cinatra-ai/default-artifact"),
    catalog: artifactCatalog("@cinatra-ai/text-artifact"),
  });
  assert.equal(verdict.undeclared, null);
  assert.equal(verdict.unresolved.key, "@cinatra-ai/default-artifact");
  assert.match(verdict.unresolved.reason, /not in the synced extension catalog/);
});

test("classifyEdge flags a target that resolves to a non-artifact kind", () => {
  const verdict = classifyEdge({
    edge: { field: "produces", source: "package.json", extension: "@cinatra-ai/some-connector" },
    declared: requiredDep("@cinatra-ai/some-connector"),
    catalog: new Map([["@cinatra-ai/some-connector", { kind: "connector", claimIds: new Set() }]]),
  });
  assert.match(verdict.unresolved.reason, /kind:"connector".*only an artifact extension can claim/s);
});

test("classifyEdge flags an objectTypeId the target does not claim, keyed distinctly", () => {
  const verdict = classifyEdge({
    edge: {
      field: "produces",
      source: "package.json",
      extension: "@cinatra-ai/email-artifacts",
      objectTypeId: "@cinatra-ai/email:subject",
    },
    declared: requiredDep("@cinatra-ai/email-artifacts"),
    catalog: artifactCatalog("@cinatra-ai/email-artifacts", ["@cinatra-ai/email:body"]),
  });
  assert.equal(verdict.undeclared, null);
  assert.equal(verdict.unresolved.key, "@cinatra-ai/email-artifacts#@cinatra-ai/email:subject");
  assert.match(verdict.unresolved.reason, /declares no such cinatra\.artifact\.objectTypes claim \(declares: @cinatra-ai\/email:body\)/);
});

test("classifyEdge accepts an objectTypeId the target does claim", () => {
  const verdict = classifyEdge({
    edge: {
      field: "produces",
      source: "package.json",
      extension: "@cinatra-ai/email-artifacts",
      objectTypeId: "@cinatra-ai/email:body",
    },
    declared: requiredDep("@cinatra-ai/email-artifacts"),
    catalog: artifactCatalog("@cinatra-ai/email-artifacts", ["@cinatra-ai/email:body"]),
  });
  assert.equal(verdict.unresolved, null);
});

test("classifyEdge reports BOTH classes when an edge is undeclared AND unresolvable", () => {
  // The exact cinatra#2537 media-transcript-agent shape at the pinned sha.
  const verdict = classifyEdge({
    edge: { field: "produces", source: "package.json", extension: "@cinatra-ai/default-artifact" },
    declared: new Map(),
    catalog: artifactCatalog("@cinatra-ai/text-artifact"),
  });
  assert.ok(verdict.undeclared);
  assert.ok(verdict.unresolved);
});

// ---------------------------------------------------------------------------
// Baseline diff + growth guard
// ---------------------------------------------------------------------------

test("diffAgainstBaseline reports only NEW (pkg, target) pairs", () => {
  const findings = {
    "@cinatra-ai/a": ["@cinatra-ai/x", "@cinatra-ai/y"], // y is new
    "@cinatra-ai/b": ["@cinatra-ai/z"], // entirely new package
  };
  const baseline = { undeclaredProducesDeps: { "@cinatra-ai/a": ["@cinatra-ai/x"] } };
  const { newViolations } = diffAgainstBaseline(findings, baseline, "undeclaredProducesDeps");
  assert.deepEqual(newViolations, { "@cinatra-ai/a": ["@cinatra-ai/y"], "@cinatra-ai/b": ["@cinatra-ai/z"] });
});

test("diffAgainstBaseline is clean when every finding is baselined, and all-new with no baseline", () => {
  const findings = { "@cinatra-ai/a": ["@cinatra-ai/x"] };
  assert.deepEqual(
    diffAgainstBaseline(findings, { undeclaredProducesDeps: { "@cinatra-ai/a": ["@cinatra-ai/x"] } }, "undeclaredProducesDeps")
      .newViolations,
    {},
  );
  assert.deepEqual(diffAgainstBaseline(findings, {}, "undeclaredProducesDeps").newViolations, findings);
});

test("diffAgainstBaseline keys each class separately (a class-1 baseline never excuses class 2)", () => {
  const baseline = { undeclaredProducesDeps: { "@cinatra-ai/a": ["@cinatra-ai/x"] }, unresolvedProducesTargets: {} };
  const { newViolations } = diffAgainstBaseline(
    { "@cinatra-ai/a": ["@cinatra-ai/x"] },
    baseline,
    "unresolvedProducesTargets",
  );
  assert.deepEqual(newViolations, { "@cinatra-ai/a": ["@cinatra-ai/x"] });
});

test("classGrowth flags pairs ADDED to the committed baseline vs the base branch", () => {
  const base = { undeclaredProducesDeps: { "@cinatra-ai/a": ["@cinatra-ai/x"] } };
  const committed = {
    undeclaredProducesDeps: { "@cinatra-ai/a": ["@cinatra-ai/x", "@cinatra-ai/y"], "@cinatra-ai/b": ["@cinatra-ai/z"] },
  };
  assert.deepEqual(classGrowth(base, committed, "undeclaredProducesDeps").grew, [
    "@cinatra-ai/a :: @cinatra-ai/y",
    "@cinatra-ai/b :: @cinatra-ai/z",
  ]);
});

test("classGrowth is empty when the committed baseline only SHRINKS", () => {
  const base = { undeclaredProducesDeps: { "@cinatra-ai/a": ["@cinatra-ai/x", "@cinatra-ai/y"] } };
  const committed = { undeclaredProducesDeps: { "@cinatra-ai/a": ["@cinatra-ai/x"] } };
  assert.deepEqual(classGrowth(base, committed, "undeclaredProducesDeps").grew, []);
});

test("no shipped class is bootstrap-eligible — an absent class in a PRESENT base baseline fails closed", () => {
  // BOOTSTRAPPABLE_CLASSES is empty by design (both classes are born with the
  // baseline file; the file-absent case is the gate's own bootstrap). Deleting a
  // section on the base branch and re-adding it must therefore read as GROWTH,
  // not as a fresh bootstrap.
  for (const cls of FINDING_CLASSES) {
    assert.equal(isClassBootstrap({}, cls), false);
    const res = classGrowth({}, { [cls]: { "@cinatra-ai/a": ["@cinatra-ai/x"] } }, cls);
    assert.equal(res.bootstrap, null);
    assert.deepEqual(res.grew, ["@cinatra-ai/a :: @cinatra-ai/x"]);
  }
});

// ---------------------------------------------------------------------------
// Live subprocess runs against a fixture tree
// ---------------------------------------------------------------------------

function writeJson(path, value) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n");
}

/** The tool-owner class (cinatra#4874), empty: a fixture baseline that does
 *  not name it gets it, so the produced-artifact tests stay about their own
 *  classes. */
const EMPTY_TOOL_CLASSES = {
  undeclaredToolOwnerDeps: {},
  "core-domain-primitive-consumed": {},
  "core-domain-owner-path": {},
  "core-domain-passthrough-path": {},
  "core-domain-register-ctx-path": {},
};

/** The bridge word every fixture tree carries (the border words come from the
 *  pinned packs' `cinatra.borderWords` and the bridge, lib/border-words.mjs). */
const FIXTURE_BRIDGE_WORD = "gizmo";

/** The border-word source of a fixture tree: the SDK's word rules (copied),
 *  a lock that pins every fixture pack, and a bridge that names the packs
 *  without a `cinatra.borderWords` declaration. */
function writeWordSource(root, extensions) {
  for (const rel of ["packages/sdk-extensions/src/border-words.ts", "packages/sdk-extensions/src/host-context.ts"]) {
    mkdirSync(join(root, rel, ".."), { recursive: true });
    writeFileSync(join(root, rel), readFileSync(join(REPO_ROOT_FOR_TESTS, rel), "utf8"));
  }
  const pinned = [];
  const silent = [];
  for (const { packageJson } of Object.values(extensions)) {
    if (typeof packageJson !== "object" || typeof packageJson?.name !== "string") continue;
    pinned.push({ packageName: packageJson.name });
    if (packageJson.cinatra?.borderWords === undefined) silent.push(packageJson.name);
  }
  writeJson(join(root, "cinatra-required-extensions.lock.json"), { packages: pinned });
  writeJson(join(root, "scripts", "audit", "border-words-bridge.json"), {
    vendor: [],
    domain: [FIXTURE_BRIDGE_WORD],
    packages: silent,
  });
}

/** A minimal repo root: extensions/<vendor>/<name>, the authz inventory
 *  (empty unless given) and the baseline location. */
function makeFixtureRoot({ extensions, baseline, inventory = { primitives: [] } }) {
  const root = mkdtempSync(join(tmpdir(), "produces-deps-gate-"));
  for (const [name, { packageJson, oasJson }] of Object.entries(extensions)) {
    const dir = join(root, "extensions", "example-org", name);
    mkdirSync(dir, { recursive: true });
    if (typeof packageJson === "string") writeFileSync(join(dir, "package.json"), packageJson);
    else writeJson(join(dir, "package.json"), packageJson);
    if (typeof oasJson === "string") {
      mkdirSync(join(dir, "cinatra"), { recursive: true });
      writeFileSync(join(dir, "cinatra", "oas.json"), oasJson);
    } else if (oasJson) writeJson(join(dir, "cinatra", "oas.json"), oasJson);
  }
  if (inventory !== null) writeJson(join(root, "src", "lib", "authz", "__generated__", "inventory.json"), inventory);
  mkdirSync(join(root, "scripts", "audit"), { recursive: true });
  writeWordSource(root, extensions);
  if (baseline) {
    writeJson(join(root, "scripts", "audit", "extension-produces-deps-gate.baseline.json"), {
      ...EMPTY_TOOL_CLASSES,
      ...baseline,
    });
  }
  return root;
}

/** No base for the floor guard unless a test names one (a CI run's own
 *  GITHUB_BASE_REF must not reach a fixture repository). */
const NO_BASE_ENV = { EXTENSION_PRODUCES_DEPS_BASE: "", GITHUB_BASE_REF: "", GITHUB_EVENT_NAME: "", FLOOR_BASE_FETCH: "0" };

function runGate(root, args = [], baseEnv = NO_BASE_ENV) {
  try {
    const stdout = execFileSync(process.execPath, [GATE_SCRIPT, ...args], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, ...baseEnv },
    });
    return { status: 0, out: stdout };
  } catch (err) {
    return { status: err.status ?? -1, out: `${err.stdout ?? ""}${err.stderr ?? ""}` };
  }
}

const producerPkg = (deps, produces) => ({
  name: "@cinatra-ai/producer-agent",
  version: "0.1.0",
  cinatra: { apiVersion: "cinatra.ai/v1", kind: "agent", dependencies: deps, produces },
});

const artifactPkg = {
  name: "@cinatra-ai/target-artifact",
  version: "0.1.0",
  cinatra: {
    apiVersion: "cinatra.ai/v1",
    kind: "artifact",
    dependencies: [],
    artifact: { objectTypes: [{ type: "@cinatra-ai/target-artifact:artifact" }] },
  },
};

const requiredEdge = {
  packageName: "@cinatra-ai/target-artifact",
  edgeType: "runtime",
  versionConstraint: { kind: "semver-range", range: "^0.1.0" },
  requirement: "required",
  kind: "artifact",
};

test("live: an UNDECLARED produced artifact fails with a NEW violation", () => {
  const root = makeFixtureRoot({
    extensions: {
      "producer-agent": { packageJson: producerPkg([], [{ extension: "@cinatra-ai/target-artifact" }]) },
      "target-artifact": { packageJson: artifactPkg },
    },
    baseline: { undeclaredProducesDeps: {}, unresolvedProducesTargets: {} },
  });
  try {
    const res = runGate(root);
    assert.equal(res.status, 1);
    assert.match(res.out, /1 NEW produced-artifact dependency violation/);
    assert.match(res.out, /@cinatra-ai\/producer-agent \[undeclaredProducesDeps\]/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("live: declaring the produced artifact as a required dependency turns the gate green", () => {
  const root = makeFixtureRoot({
    extensions: {
      "producer-agent": { packageJson: producerPkg([requiredEdge], [{ extension: "@cinatra-ai/target-artifact" }]) },
      "target-artifact": { packageJson: artifactPkg },
    },
    baseline: { undeclaredProducesDeps: {}, unresolvedProducesTargets: {} },
  });
  try {
    const res = runGate(root);
    assert.equal(res.status, 0);
    assert.match(res.out, /OK — no new undeclared produced-artifact dependencies/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("live: an OAS-only produces edge is caught even when package.json declares none", () => {
  const pkg = producerPkg([], undefined);
  delete pkg.cinatra.produces;
  const root = makeFixtureRoot({
    extensions: {
      "producer-agent": {
        packageJson: pkg,
        oasJson: { metadata: { cinatra: { produces: [{ extension: "@cinatra-ai/target-artifact" }] } } },
      },
      "target-artifact": { packageJson: artifactPkg },
    },
    baseline: { undeclaredProducesDeps: {}, unresolvedProducesTargets: {} },
  });
  try {
    const res = runGate(root);
    assert.equal(res.status, 1);
    assert.match(res.out, /cinatra\.produces \(cinatra\/oas\.json\)/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("live: a baselined offender stays green, and a SECOND offender still fails", () => {
  const baseline = {
    undeclaredProducesDeps: { "@cinatra-ai/producer-agent": ["@cinatra-ai/target-artifact"] },
    unresolvedProducesTargets: {},
  };
  const clean = makeFixtureRoot({
    extensions: {
      "producer-agent": { packageJson: producerPkg([], [{ extension: "@cinatra-ai/target-artifact" }]) },
      "target-artifact": { packageJson: artifactPkg },
    },
    baseline,
  });
  try {
    assert.equal(runGate(clean).status, 0);
  } finally {
    rmSync(clean, { recursive: true, force: true });
  }

  const second = producerPkg([], [{ extension: "@cinatra-ai/target-artifact" }]);
  second.name = "@cinatra-ai/second-agent";
  const dirty = makeFixtureRoot({
    extensions: {
      "producer-agent": { packageJson: producerPkg([], [{ extension: "@cinatra-ai/target-artifact" }]) },
      "second-agent": { packageJson: second },
      "target-artifact": { packageJson: artifactPkg },
    },
    baseline,
  });
  try {
    const res = runGate(dirty);
    assert.equal(res.status, 1);
    assert.match(res.out, /@cinatra-ai\/second-agent/);
    assert.doesNotMatch(res.out, /NEW.*\n.*@cinatra-ai\/producer-agent/);
  } finally {
    rmSync(dirty, { recursive: true, force: true });
  }
});

test("live: a produced target absent from the catalog fails even when declared as a required dependency", () => {
  const root = makeFixtureRoot({
    extensions: {
      "producer-agent": {
        packageJson: producerPkg(
          [{ ...requiredEdge, packageName: "@cinatra-ai/retired-artifact" }],
          [{ extension: "@cinatra-ai/retired-artifact" }],
        ),
      },
      "target-artifact": { packageJson: artifactPkg },
    },
    baseline: { undeclaredProducesDeps: {}, unresolvedProducesTargets: {} },
  });
  try {
    const res = runGate(root);
    assert.equal(res.status, 1);
    assert.match(res.out, /\[unresolvedProducesTargets\]/);
    assert.match(res.out, /not in the synced extension catalog/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("live: --write-baseline REFUSES to write over a malformed declaration", () => {
  const root = makeFixtureRoot({
    extensions: {
      "producer-agent": { packageJson: producerPkg([], "not-an-array") },
      "target-artifact": { packageJson: artifactPkg },
    },
  });
  try {
    const res = runGate(root, ["--write-baseline"]);
    assert.equal(res.status, 1);
    assert.match(res.out, /REFUSING --write-baseline/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("live: a malformed produces declaration is a HARD fail, never baselineable", () => {
  const root = makeFixtureRoot({
    extensions: {
      "producer-agent": { packageJson: producerPkg([], "not-an-array") },
      "target-artifact": { packageJson: artifactPkg },
    },
    // Even a baseline naming the package cannot excuse an unreadable shape.
    baseline: { undeclaredProducesDeps: { "@cinatra-ai/producer-agent": ["@cinatra-ai/target-artifact"] }, unresolvedProducesTargets: {} },
  });
  try {
    const res = runGate(root);
    assert.equal(res.status, 1);
    assert.match(res.out, /malformed produces\/consumes declaration/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("live: an EMPTY extensions tree fails closed (never a vacuous pass)", () => {
  const root = mkdtempSync(join(tmpdir(), "produces-deps-gate-empty-"));
  mkdirSync(join(root, "scripts", "audit"), { recursive: true });
  try {
    const res = runGate(root);
    assert.equal(res.status, 2);
    assert.match(res.out, /refusing to pass vacuously/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("live: --report lists every offender and exits 0 (the reproducible audit mode)", () => {
  const root = makeFixtureRoot({
    extensions: {
      "producer-agent": { packageJson: producerPkg([], [{ extension: "@cinatra-ai/target-artifact" }]) },
      "target-artifact": { packageJson: artifactPkg },
    },
    baseline: { undeclaredProducesDeps: {}, unresolvedProducesTargets: {} },
  });
  try {
    const res = runGate(root, ["--report"]);
    assert.equal(res.status, 0);
    assert.match(res.out, /undeclaredProducesDeps:/);
    assert.match(res.out, /@cinatra-ai\/producer-agent/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("live: the growth guard blocks regenerate-to-pass and reports the gate bootstrap", () => {
  const root = makeFixtureRoot({
    extensions: {
      "producer-agent": { packageJson: producerPkg([], [{ extension: "@cinatra-ai/target-artifact" }]) },
      "target-artifact": { packageJson: artifactPkg },
    },
    baseline: {
      undeclaredProducesDeps: { "@cinatra-ai/producer-agent": ["@cinatra-ai/target-artifact"] },
      unresolvedProducesTargets: {},
    },
  });
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  try {
    git("init", "-q");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "t");
    git("add", "-A");
    git("commit", "-qm", "base");
    const baseSha = git("rev-parse", "HEAD").trim();

    // (a) base HAS the baseline file and the committed baseline is unchanged → clean.
    const same = execFileSync(process.execPath, [GATE_SCRIPT], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, EXTENSION_PRODUCES_DEPS_BASE: baseSha },
    });
    assert.match(same, /OK — no new undeclared/);

    // (b) the committed baseline GROWS vs the base → FAIL, even though the
    //     scan itself would be fully baselined.
    writeJson(join(root, "scripts", "audit", "extension-produces-deps-gate.baseline.json"), {
      undeclaredProducesDeps: {
        "@cinatra-ai/producer-agent": ["@cinatra-ai/target-artifact"],
        "@cinatra-ai/laundered-agent": ["@cinatra-ai/target-artifact"],
      },
      unresolvedProducesTargets: {},
    });
    let grewOut = "";
    let grewStatus = 0;
    try {
      execFileSync(process.execPath, [GATE_SCRIPT], {
        cwd: root,
        encoding: "utf8",
        env: { ...process.env, EXTENSION_PRODUCES_DEPS_BASE: baseSha },
      });
    } catch (err) {
      grewStatus = err.status;
      grewOut = `${err.stdout ?? ""}${err.stderr ?? ""}`;
    }
    assert.equal(grewStatus, 1);
    assert.match(grewOut, /committed baseline GREW/);
    assert.match(grewOut, /\[undeclaredProducesDeps\] @cinatra-ai\/laundered-agent/);

    // (c) an unresolvable base ref fails CLOSED rather than skipping the guard.
    let badRefStatus = 0;
    let badRefOut = "";
    try {
      execFileSync(process.execPath, [GATE_SCRIPT], {
        cwd: root,
        encoding: "utf8",
        env: { ...process.env, EXTENSION_PRODUCES_DEPS_BASE: "0000000000000000000000000000000000000000" },
      });
    } catch (err) {
      badRefStatus = err.status;
      badRefOut = `${err.stdout ?? ""}${err.stderr ?? ""}`;
    }
    assert.equal(badRefStatus, 1);
    assert.match(badRefOut, /did not resolve/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("live: a base ref with NO baseline file reports the gate bootstrap instead of growth", () => {
  const root = makeFixtureRoot({
    extensions: {
      "producer-agent": { packageJson: producerPkg([], [{ extension: "@cinatra-ai/target-artifact" }]) },
      "target-artifact": { packageJson: artifactPkg },
    },
  });
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  try {
    git("init", "-q");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "t");
    git("add", "-A");
    git("commit", "-qm", "base-without-baseline");
    const baseSha = git("rev-parse", "HEAD").trim();

    // The introducing PR writes the baseline with its grandfathered entries.
    writeJson(join(root, "scripts", "audit", "extension-produces-deps-gate.baseline.json"), {
      undeclaredProducesDeps: { "@cinatra-ai/producer-agent": ["@cinatra-ai/target-artifact"] },
      unresolvedProducesTargets: {},
      ...EMPTY_TOOL_CLASSES,
    });
    const out = execFileSync(process.execPath, [GATE_SCRIPT], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, EXTENSION_PRODUCES_DEPS_BASE: baseSha },
    });
    assert.match(out, /gate bootstrap: 1 grandfathered entries/);
    assert.match(out, /OK — no new undeclared/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("discoverExtensionDirs finds vendor/name dirs with a manifest and skips the rest", () => {
  const root = makeFixtureRoot({
    extensions: {
      "producer-agent": { packageJson: producerPkg([], []) },
      "target-artifact": { packageJson: artifactPkg },
    },
  });
  try {
    mkdirSync(join(root, "extensions", "example-org", "no-manifest"), { recursive: true });
    mkdirSync(join(root, "extensions", "example-org", "node_modules"), { recursive: true });
    const dirs = discoverExtensionDirs(join(root, "extensions")).map((d) => d.split("/").pop());
    assert.deepEqual(dirs, ["producer-agent", "target-artifact"]);
    assert.deepEqual(discoverExtensionDirs(join(root, "does-not-exist")), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// The tool-owner rule (cinatra#4874): a pack's DECLARED use (cinatra.consumes)
// of a tool that ANOTHER pack registers needs that pack in its
// cinatra.dependencies. Every test below runs the gate on a fixture tree;
// before the rule the gate passed each of them (exit 0, no tool-owner line), so
// each fails before by assertion.
// ---------------------------------------------------------------------------

const ownerPkg = {
  name: "@cinatra-ai/owner-connector",
  version: "0.1.0",
  cinatra: { apiVersion: "cinatra.ai/v1", kind: "connector", dependencies: [] },
};

const ownerEdge = {
  packageName: "@cinatra-ai/owner-connector",
  edgeType: "runtime",
  versionConstraint: { kind: "semver-range", range: "*" },
  requirement: "required",
  kind: "connector",
};

const consumerPkg = (deps, consumes = []) => ({
  name: "@cinatra-ai/consumer-agent",
  version: "0.1.0",
  cinatra: { apiVersion: "cinatra.ai/v1", kind: "agent", dependencies: deps, consumes },
});

/** The inventory: one tool of the owner pack, one core tool. */
const toolInventory = {
  primitives: [
    { primitiveName: "owner_tool", file: "extensions/example-org/owner-connector/src/mcp/module.ts", line: 1 },
    { primitiveName: "core_tool", file: "packages/core-thing/src/mcp/schemas.ts", line: 1 },
  ],
};

const consume = (primitive) => ({ primitive, requirement: "required" });
const NO_PRODUCES_FINDINGS = { undeclaredProducesDeps: {}, unresolvedProducesTargets: {} };

test("live: a pack that declares a use of another pack's tool without declaring that pack fails", () => {
  const root = makeFixtureRoot({
    extensions: {
      "consumer-agent": { packageJson: consumerPkg([], [consume("owner_tool"), consume("core_tool")]) },
      "owner-connector": { packageJson: ownerPkg },
    },
    baseline: NO_PRODUCES_FINDINGS,
    inventory: toolInventory,
  });
  try {
    const res = runGate(root);
    assert.equal(res.status, 1, res.out);
    assert.match(res.out, /\[undeclaredToolOwnerDeps\] NEW @cinatra-ai\/consumer-agent :: owner_tool/);
    assert.match(res.out, /registered by @cinatra-ai\/owner-connector/);
    // The core tool is no finding: the rule counts a tool registered outside
    // extensions/ as core's (see the next test for what that leaves out).
    assert.doesNotMatch(res.out, /core_tool/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("live: a tool core registers on behalf of a pack counts as core's and is outside the rule", () => {
  // The owner is read from the registering file only. A host facade that core
  // registers but that works only with a pack installed (the shape of a blog
  // publish facade backed by a connector) is core's here, so a use of it
  // without a dependency on the backing pack passes this rule. The product's
  // record of such backing packs is the private ownership registry that the
  // central closure gate reads; this rule does not restate it.
  const inventory = {
    primitives: [
      ...toolInventory.primitives,
      { primitiveName: "core_facade_backed_by_owner", file: "src/lib/example/mcp/registry.ts", line: 1 },
    ],
  };
  const root = makeFixtureRoot({
    extensions: {
      "consumer-agent": { packageJson: consumerPkg([], [consume("core_facade_backed_by_owner")]) },
      "owner-connector": { packageJson: ownerPkg },
    },
    baseline: NO_PRODUCES_FINDINGS,
    inventory,
  });
  try {
    const res = runGate(root);
    assert.equal(res.status, 0, res.out);
    assert.match(res.out, /tool-owner rule: 1 declared tool uses, 0 undeclaredToolOwnerDeps;/);
    assert.doesNotMatch(res.out, /core_facade_backed_by_owner/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("live: declaring the owning pack in cinatra.dependencies turns the tool rule green", () => {
  const root = makeFixtureRoot({
    extensions: {
      "consumer-agent": { packageJson: consumerPkg([ownerEdge], [consume("owner_tool")]) },
      "owner-connector": { packageJson: ownerPkg },
    },
    baseline: NO_PRODUCES_FINDINGS,
    inventory: toolInventory,
  });
  try {
    const res = runGate(root);
    assert.equal(res.status, 0, res.out);
    assert.match(res.out, /tool-owner rule: 1 declared tool uses, 0 undeclaredToolOwnerDeps;/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("live: a tool with no inventory row is printed as owner not recorded and does not fail (cinatra#4895)", () => {
  // A self-facade tool such as `extension_tool` resolves against the caller's
  // own manifest and has no inventory row: a NEW pack using it must pass.
  const root = makeFixtureRoot({
    extensions: { "consumer-agent": { packageJson: consumerPkg([], [consume("nobody_registers_this")]) } },
    baseline: NO_PRODUCES_FINDINGS,
    inventory: toolInventory,
  });
  try {
    const res = runGate(root);
    assert.equal(res.status, 0, res.out);
    assert.match(res.out, /owner not recorded: @cinatra-ai\/consumer-agent :: nobody_registers_this/);
    assert.match(res.out, /1 declared uses whose owner is not recorded \(not judged, cinatra#4895\)/);
    const report = runGate(root, ["--report"]);
    assert.match(report.out, /owner not recorded: @cinatra-ai\/consumer-agent :: nobody_registers_this/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("live: an inventory row in no pack of the tree, or with two owners, contradicts itself and fails unlisted", () => {
  const cases = [
    {
      name: "no pack",
      inventory: { primitives: [{ primitiveName: "gone_tool", file: "extensions/example-org/retired-connector/src/x.ts" }] },
      expect: /the inventory contradicts itself: the inventory names extensions\/example-org\/retired-connector\/src\/x\.ts, which is in no pack/,
    },
    {
      name: "two owners",
      inventory: {
        primitives: [
          { primitiveName: "gone_tool", file: "extensions/example-org/owner-connector/src/a.ts" },
          { primitiveName: "gone_tool", file: "packages/core-thing/src/b.ts" },
        ],
      },
      expect: /the inventory contradicts itself: the inventory registers it in more than one owner/,
    },
  ];
  for (const c of cases) {
    const root = makeFixtureRoot({
      extensions: {
        "consumer-agent": { packageJson: consumerPkg([], [consume("gone_tool")]) },
        "owner-connector": { packageJson: ownerPkg },
      },
      baseline: NO_PRODUCES_FINDINGS,
      inventory: c.inventory,
    });
    try {
      const res = runGate(root);
      assert.equal(res.status, 1, `${c.name}: ${res.out}`);
      assert.match(res.out, c.expect, c.name);
      // A contradiction is never written to the list.
      const written = runGate(root, ["--write-baseline"]);
      assert.equal(written.status, 1, `${c.name}: ${written.out}`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("live: only package.json cinatra.consumes is read: a tool named in the OAS mirror, a flow step or code is outside the rule", () => {
  const oasJson = {
    component_type: "Flow",
    metadata: { cinatra: { consumes: [consume("owner_tool")] } },
    $referenced_components: {
      call_owner: {
        component_type: "ApiNode",
        id: "call_owner",
        url: "{{CINATRA_BASE_URL}}/api/agents/passthrough",
        data: { tool: "owner_tool", input: {} },
      },
      model_step: {
        component_type: "ApiNode",
        id: "model_step",
        url: "{{CINATRA_BASE_URL}}/api/llm-bridge",
        metadata: { cinatra: { tools: ["owner_tool"] } },
      },
    },
  };
  const root = makeFixtureRoot({
    extensions: {
      "consumer-agent": { packageJson: consumerPkg([], [consume("core_tool")]), oasJson },
      "owner-connector": { packageJson: ownerPkg },
    },
    baseline: NO_PRODUCES_FINDINGS,
    inventory: toolInventory,
  });
  try {
    mkdirSync(join(root, "extensions", "example-org", "consumer-agent", "src"), { recursive: true });
    writeFileSync(
      join(root, "extensions", "example-org", "consumer-agent", "src", "call.ts"),
      'export const f = (ctx: any) => ctx.mcp.callPrimitive("owner_tool", {});\n',
    );
    const res = runGate(root);
    assert.equal(res.status, 0, res.out);
    assert.match(res.out, /tool-owner rule: 1 declared tool uses, 0 undeclaredToolOwnerDeps;/);
    assert.doesNotMatch(res.out, /owner_tool/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("collectConsumedTools reads consumes entries as the SDK parser defines them", () => {
  const read = (consumes) => collectConsumedTools({ cinatra: { consumes } });
  assert.deepEqual(read([{ primitive: "a_tool", requirement: "optional" }, consume("b_tool")]).uses, [
    { primitive: "a_tool", requirement: "optional", source: "package.json cinatra.consumes[0]" },
    { primitive: "b_tool", requirement: "required", source: "package.json cinatra.consumes[1]" },
  ]);
  assert.deepEqual(collectConsumedTools({ cinatra: {} }), { uses: [], malformed: [] });
  assert.deepEqual(collectConsumedTools({}), { uses: [], malformed: [] });
  // An entry that is not a consumed primitive is collectProducesEdges' to read.
  assert.deepEqual(read([{ extension: "@example-org/x-artifact" }, { primitive: "  " }, "junk"]), { uses: [], malformed: [] });
  // A missing or unknown requirement, or a duplicate, is refused (the SDK parser throws).
  assert.match(read([{ primitive: "a_tool" }]).malformed[0], /the requirement of "a_tool" must be one of required\|optional \(got null\)/);
  assert.match(read([{ primitive: "a_tool", requirement: "maybe" }]).malformed[0], /got "maybe"/);
  assert.match(read([consume("a_tool"), consume("a_tool")]).malformed[0], /"a_tool" is declared more than once/);
});

test("live: a declared owner backs a use exactly as the dependency validator accepts it", () => {
  const edge = (requirement, edgeType = "runtime") => ({ ...ownerEdge, requirement, edgeType });
  const cases = [
    { name: "required use + optional edge", use: "required", dep: edge("optional"), fails: true },
    { name: "required use + required peer edge", use: "required", dep: edge("required", "peer"), fails: true },
    { name: "required use + required runtime edge", use: "required", dep: edge("required"), fails: false },
    { name: "required use + required install-time edge", use: "required", dep: edge("required", "install-time"), fails: false },
    { name: "optional use + optional edge", use: "optional", dep: edge("optional"), fails: false },
    { name: "optional use + optional peer edge", use: "optional", dep: edge("optional", "peer"), fails: false },
  ];
  for (const c of cases) {
    const root = makeFixtureRoot({
      extensions: {
        "consumer-agent": { packageJson: consumerPkg([c.dep], [{ primitive: "owner_tool", requirement: c.use }]) },
        "owner-connector": { packageJson: ownerPkg },
      },
      baseline: NO_PRODUCES_FINDINGS,
      inventory: toolInventory,
    });
    try {
      const res = runGate(root);
      assert.equal(res.status, c.fails ? 1 : 0, `${c.name}: ${res.out}`);
      if (c.fails) {
        assert.match(res.out, /\[undeclaredToolOwnerDeps\] NEW @cinatra-ai\/consumer-agent :: owner_tool/, c.name);
        assert.match(res.out, /which is not install-blocking/, c.name);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("live: tools named like Object.prototype keys are findings like any other", () => {
  const names = ["constructor", "__proto__", "toString"];
  const root = makeFixtureRoot({
    extensions: {
      "consumer-agent": { packageJson: consumerPkg([], names.map(consume)) },
      "owner-connector": { packageJson: ownerPkg },
    },
    baseline: NO_PRODUCES_FINDINGS,
    inventory: {
      primitives: names.map((n) => ({ primitiveName: n, file: "extensions/example-org/owner-connector/src/mcp/module.ts" })),
    },
  });
  try {
    const res = runGate(root);
    assert.equal(res.status, 1, res.out);
    for (const n of names) assert.match(res.out, new RegExp(`\\[undeclaredToolOwnerDeps\\] NEW @cinatra-ai\\/consumer-agent :: ${n}\\b`));
    // Written to the list, each is kept as its own entry and then tolerated.
    const written = runGate(root, ["--write-baseline"]);
    assert.equal(written.status, 0, written.out);
    const baseline = JSON.parse(readFileSync(join(root, "scripts", "audit", "extension-produces-deps-gate.baseline.json"), "utf8"));
    assert.deepEqual(Object.keys(baseline.undeclaredToolOwnerDeps["@cinatra-ai/consumer-agent"]).sort(), [...names].sort());
    const again = runGate(root);
    assert.equal(again.status, 0, again.out);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the install-blocking reading mirrors the dependency closure and the validator (drift guard)", () => {
  const predicate = 'return dep.requirement === "required" && dep.edgeType !== "peer";';
  const read = (rel) => readFileSync(join(REPO_ROOT_FOR_TESTS, rel), "utf8");
  const closure = read("packages/extensions/src/dependency-closure.ts");
  const validator = read("packages/extensions/src/dependency-declaration-validator.ts");
  const types = read("packages/extensions/src/canonical-types.ts");
  assert.ok(closure.includes(`export function isInstallBlockingEdge(dep: ExtensionDependency): boolean {\n  ${predicate}`));
  assert.ok(validator.includes(`function isInstallBlockingEdge(dep: ExtensionDependency): boolean {\n  ${predicate}`));
  // The validator's requirement rule the gate mirrors: only a REQUIRED use
  // needs an install-blocking edge; any declared edge backs an optional one.
  assert.ok(validator.includes('if (c.requirement === "required" && !isInstallBlockingEdge(declared)) {'));
  assert.ok(types.includes('export const DEPENDENCY_REQUIREMENTS = ["required", "optional"] as const;'));
  assert.ok(types.includes('export const DEPENDENCY_EDGE_TYPES = ["runtime", "install-time", "peer"] as const;'));
  assert.ok(readFileSync(GATE_SCRIPT, "utf8").includes(predicate));
  // The requirements a consumes entry may carry (the SDK's DEPENDENCY_REQUIREMENTS).
  const sdk = read("packages/sdk-extensions/src/dependencies.ts");
  assert.ok(sdk.includes(`export const DEPENDENCY_REQUIREMENTS = ${JSON.stringify(CONSUME_REQUIREMENTS).replaceAll(",", ", ")} as const;`));
  const consumes = read("packages/sdk-extensions/src/consumes.ts");
  assert.ok(consumes.includes("if (!(DEPENDENCY_REQUIREMENTS as readonly string[]).includes(v.requirement as string)) {"));
  assert.ok(consumes.includes("if (seen.has(c.primitive)) {"));
});

test("live: an unreadable manifest, flow, consumes entry or inventory is reported, never skipped", () => {
  const cases = [
    {
      name: "manifest",
      ext: { packageJson: "{ not json" },
      expect: /unreadable JSON at extensions\/example-org\/consumer-agent\/package\.json/,
      status: 2,
    },
    {
      name: "flow",
      ext: { packageJson: consumerPkg([]), oasJson: "{ not json" },
      expect: /unreadable JSON at extensions\/example-org\/consumer-agent\/cinatra\/oas\.json/,
      status: 2,
    },
    {
      name: "consumes entry",
      ext: { packageJson: consumerPkg([], [{ primitive: "owner_tool", requirement: "sometimes" }]) },
      expect: /consumer-agent: package\.json cinatra\.consumes\[0\]: the requirement of "owner_tool" must be one of required\|optional/,
      status: 1,
    },
  ];
  for (const c of cases) {
    const root = makeFixtureRoot({
      extensions: { "consumer-agent": c.ext },
      baseline: NO_PRODUCES_FINDINGS,
      inventory: toolInventory,
    });
    try {
      const res = runGate(root);
      assert.equal(res.status, c.status, `${c.name}: ${res.out}`);
      assert.match(res.out, c.expect, c.name);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
  const noInventory = makeFixtureRoot({
    extensions: { "consumer-agent": { packageJson: consumerPkg([]) } },
    baseline: NO_PRODUCES_FINDINGS,
    inventory: null,
  });
  try {
    const res = runGate(noInventory);
    assert.equal(res.status, 2, res.out);
    assert.match(res.out, /the authz inventory src\/lib\/authz\/__generated__\/inventory\.json is missing/);
  } finally {
    rmSync(noInventory, { recursive: true, force: true });
  }
});

test("live: a listed entry is tolerated, a STALE one fails, and an entry without a reason fails", () => {
  const listed = { "@cinatra-ai/consumer-agent": { owner_tool: "tolerated: fixed in the pack, pin bump pending" } };
  const extensions = {
    "consumer-agent": { packageJson: consumerPkg([], [consume("owner_tool")]) },
    "owner-connector": { packageJson: ownerPkg },
  };
  const ok = makeFixtureRoot({ extensions, baseline: { undeclaredToolOwnerDeps: listed }, inventory: toolInventory });
  const stale = makeFixtureRoot({
    extensions: { ...extensions, "consumer-agent": { packageJson: consumerPkg([ownerEdge], [consume("owner_tool")]) } },
    baseline: { undeclaredToolOwnerDeps: listed },
    inventory: toolInventory,
  });
  const noReason = makeFixtureRoot({
    extensions,
    baseline: { undeclaredToolOwnerDeps: { "@cinatra-ai/consumer-agent": { owner_tool: "" } } },
    inventory: toolInventory,
  });
  try {
    const okRun = runGate(ok);
    assert.equal(okRun.status, 0, okRun.out);
    assert.match(okRun.out, /tool-owner rule: 1 declared tool uses, 1 undeclaredToolOwnerDeps/);
    const s = runGate(stale);
    assert.equal(s.status, 1, s.out);
    assert.match(s.out, /\[undeclaredToolOwnerDeps\] STALE @cinatra-ai\/consumer-agent :: owner_tool/);
    const r = runGate(noReason);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /owner_tool has no reason/);
  } finally {
    for (const root of [ok, stale, noReason]) rmSync(root, { recursive: true, force: true });
  }
});

test("live: the shared floor base guard — the introducing change seeds once, growth is refused, a shrink passes, a removed class fails", () => {
  const extensions = {
    "consumer-agent": { packageJson: consumerPkg([], [consume("owner_tool")]) },
    "owner-connector": { packageJson: ownerPkg },
  };
  const inventory = {
    primitives: [
      ...toolInventory.primitives,
      { primitiveName: "owner_tool_two", file: "extensions/example-org/owner-connector/src/mcp/module.ts" },
    ],
  };
  const root = makeFixtureRoot({ extensions, baseline: NO_PRODUCES_FINDINGS, inventory });
  const baselinePath = join(root, "scripts", "audit", "extension-produces-deps-gate.baseline.json");
  const consumerPath = join(root, "extensions", "example-org", "consumer-agent", "package.json");
  // The base holds the produced-artifact classes only: the tool classes are new there.
  writeJson(baselinePath, NO_PRODUCES_FINDINGS);
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  const seeded = {
    undeclaredToolOwnerDeps: { "@cinatra-ai/consumer-agent": { owner_tool: "seeded with the rule" } },
    "core-domain-primitive-consumed": {},
    "core-domain-owner-path": {},
    "core-domain-passthrough-path": {},
    "core-domain-register-ctx-path": {},
  };
  const env = (ref) => ({ ...NO_BASE_ENV, EXTENSION_PRODUCES_DEPS_BASE: ref });
  try {
    git("init", "-q");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "t");
    git("add", "-A");
    git("commit", "-qm", "base-without-tool-classes");

    // (a) the introducing change seeds the classes once.
    writeJson(baselinePath, { ...NO_PRODUCES_FINDINGS, ...seeded });
    const seed = runGate(root, [], env(git("rev-parse", "HEAD").trim()));
    assert.equal(seed.status, 0, seed.out);
    assert.match(seed.out, /undeclaredToolOwnerDeps seed: 1 entries/);
    git("add", "-A");
    git("commit", "-qm", "seeded");
    const seededSha = git("rev-parse", "HEAD").trim();

    // (b) a NEW listed entry against the seeded base is growth: refused, even
    //     though the scan finds it.
    writeFileSync(consumerPath, JSON.stringify(consumerPkg([], [consume("owner_tool"), consume("owner_tool_two")])));
    writeJson(baselinePath, {
      ...NO_PRODUCES_FINDINGS,
      ...seeded,
      undeclaredToolOwnerDeps: {
        "@cinatra-ai/consumer-agent": { owner_tool: "seeded with the rule", owner_tool_two: "added later" },
      },
    });
    const grew = runGate(root, [], env(seededSha));
    assert.equal(grew.status, 1, grew.out);
    assert.match(grew.out, /GREW against the base/);
    assert.match(grew.out, /\[undeclaredToolOwnerDeps\] @cinatra-ai\/consumer-agent :: owner_tool_two/);

    // (c) the pack declares its owner and the entry goes: a shrink passes.
    writeFileSync(consumerPath, JSON.stringify(consumerPkg([ownerEdge], [consume("owner_tool"), consume("owner_tool_two")])));
    writeJson(baselinePath, { ...NO_PRODUCES_FINDINGS, ...seeded, undeclaredToolOwnerDeps: {} });
    const shrink = runGate(root, [], env(seededSha));
    assert.equal(shrink.status, 0, shrink.out);
    assert.match(shrink.out, /does not grow against the base/);

    // (d) removing a class (to seed it again later) fails.
    writeJson(baselinePath, { ...NO_PRODUCES_FINDINGS });
    const removed = runGate(root, [], env(seededSha));
    assert.equal(removed.status, 1, removed.out);
    assert.match(removed.out, /the baseline has no `undeclaredToolOwnerDeps` map/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the gate decides owners from the inventory and its code names no pack and no tool", () => {
  const ts = require("typescript");
  const source = readFileSync(GATE_SCRIPT, "utf8");
  const sf = ts.createSourceFile("gate.mjs", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const literals = [];
  const visit = (node) => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) literals.push(node.text);
    else if (ts.isTemplateExpression(node)) literals.push(node.head.text, ...node.templateSpans.map((s) => s.literal.text));
    ts.forEachChild(node, visit);
  };
  visit(sf);
  // The owner of a tool comes from the generated inventory, read by its path.
  assert.ok(literals.includes("src/lib/authz/__generated__/inventory.json"), "the gate reads the authz inventory");
  const inventory = JSON.parse(readFileSync(join(REPO_ROOT_FOR_TESTS, "src/lib/authz/__generated__/inventory.json"), "utf8"));
  const toolNames = new Set(inventory.primitives.map((p) => p.primitiveName));
  assert.deepEqual(literals.filter((l) => toolNames.has(l)), []);
  assert.deepEqual(literals.filter((l) => /^@[\w-]+\/[\w-]+$/.test(l)), []);
});

// ---------------------------------------------------------------------------
// core-domain-primitive-consumed (cinatra#4876, stage 1): a pack's DECLARED
// use (cinatra.consumes) of a tool that CORE registers is a finding when the
// tool's name carries a border word (a word a pinned pack declares in
// cinatra.borderWords, or a bridge word) as a whole token. Before the class
// the gate passed each fixture below (exit 0, no class line), so each test
// fails before by assertion.
// ---------------------------------------------------------------------------

/** A pack that declares its own border word `acme` (a domain word). */
const wordOwnerPkg = {
  name: "@example-org/acme-connector",
  version: "0.1.0",
  cinatra: {
    apiVersion: "cinatra.ai/v1",
    kind: "connector",
    dependencies: [],
    borderWords: { vendor: [], domain: ["acme"] },
  },
};

const wordOwnerEdge = {
  packageName: "@example-org/acme-connector",
  edgeType: "runtime",
  versionConstraint: { kind: "semver-range", range: "*" },
  requirement: "required",
  kind: "connector",
};

const wordConsumerPkg = (consumes, deps = []) => ({
  name: "@example-org/widget-agent",
  version: "0.1.0",
  cinatra: { apiVersion: "cinatra.ai/v1", kind: "agent", dependencies: deps, consumes },
});

/** Core registers a tool named with the declared word, one named with the
 *  bridge word, one whose token only CONTAINS the word, and a neutral one; the
 *  word-owning pack registers one named with its own word. */
const wordInventory = {
  primitives: [
    { primitiveName: "acme_widget_send", file: "packages/core-thing/src/mcp/schemas.ts", line: 1, road: "mcp" },
    { primitiveName: `${FIXTURE_BRIDGE_WORD}_list`, file: "src/app/api/agents/passthrough/route.ts", line: 2, road: "passthrough" },
    { primitiveName: "acmeco_read", file: "packages/core-thing/src/mcp/schemas.ts", line: 3, road: "mcp" },
    { primitiveName: "records_update", file: "packages/core-thing/src/mcp/schemas.ts", line: 4, road: "mcp" },
    { primitiveName: "acme_owner_tool", file: "extensions/example-org/acme-connector/src/mcp/module.ts", line: 5, road: "mcp" },
  ],
};

const CDP = "core-domain-primitive-consumed";

test("live: a pack that declares a core tool named with a border word fails as core-domain-primitive-consumed", () => {
  const root = makeFixtureRoot({
    extensions: {
      "widget-agent": {
        packageJson: wordConsumerPkg([consume("acme_widget_send"), consume(`${FIXTURE_BRIDGE_WORD}_list`), consume("acmeco_read")]),
      },
      "acme-connector": { packageJson: wordOwnerPkg },
    },
    baseline: NO_PRODUCES_FINDINGS,
    inventory: wordInventory,
  });
  try {
    const res = runGate(root);
    assert.equal(res.status, 1, res.out);
    // A word a pinned pack declares, and a word of the bridge.
    assert.match(res.out, /\[core-domain-primitive-consumed\] NEW @example-org\/widget-agent :: acme_widget_send — .*registered by core \(packages\/core-thing\/src\/mcp\/schemas\.ts\).*"acme"/);
    assert.match(res.out, new RegExp(`\\[core-domain-primitive-consumed\\] NEW @example-org/widget-agent :: ${FIXTURE_BRIDGE_WORD}_list — .*"${FIXTURE_BRIDGE_WORD}"`));
    // The word must be a whole token of the name: `acmeco` is not `acme`.
    assert.doesNotMatch(res.out, /acmeco_read/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("live: a pack that declares a core tool with a neutral name passes the class", () => {
  const root = makeFixtureRoot({
    extensions: {
      "widget-agent": { packageJson: wordConsumerPkg([consume("records_update")]) },
      "acme-connector": { packageJson: wordOwnerPkg },
    },
    baseline: NO_PRODUCES_FINDINGS,
    inventory: wordInventory,
  });
  try {
    const res = runGate(root);
    assert.equal(res.status, 0, res.out);
    assert.match(res.out, /tool-owner rule: 1 declared tool uses, 0 undeclaredToolOwnerDeps; 0 core-domain-primitive-consumed;/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("live: a pack-owned tool, or a tool with no inventory row, is not judged by core-domain-primitive-consumed", () => {
  const root = makeFixtureRoot({
    extensions: {
      "widget-agent": {
        packageJson: wordConsumerPkg([consume("acme_owner_tool"), consume("acme_nobody_registers")], [wordOwnerEdge]),
      },
      "acme-connector": { packageJson: wordOwnerPkg },
    },
    baseline: NO_PRODUCES_FINDINGS,
    inventory: wordInventory,
  });
  try {
    const res = runGate(root);
    assert.equal(res.status, 0, res.out);
    assert.match(res.out, /2 declared tool uses, 0 undeclaredToolOwnerDeps; 0 core-domain-primitive-consumed;/);
    // The unrecorded one stays visible through the tool-owner rule's line.
    assert.match(res.out, /owner not recorded: @example-org\/widget-agent :: acme_nobody_registers/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("live: a listed core-domain-primitive-consumed entry is tolerated, a STALE one fails, and --write-baseline records a finding", () => {
  const listed = { "@example-org/widget-agent": { acme_widget_send: "tolerated: the pack moves the tool, pin bump pending" } };
  const extensions = {
    "widget-agent": { packageJson: wordConsumerPkg([consume("acme_widget_send")]) },
    "acme-connector": { packageJson: wordOwnerPkg },
  };
  const ok = makeFixtureRoot({ extensions, baseline: { [CDP]: listed }, inventory: wordInventory });
  const stale = makeFixtureRoot({
    extensions: { ...extensions, "widget-agent": { packageJson: wordConsumerPkg([consume("records_update")]) } },
    baseline: { [CDP]: listed },
    inventory: wordInventory,
  });
  const fresh = makeFixtureRoot({ extensions, baseline: NO_PRODUCES_FINDINGS, inventory: wordInventory });
  try {
    const okRun = runGate(ok);
    assert.equal(okRun.status, 0, okRun.out);
    assert.match(okRun.out, /; 1 core-domain-primitive-consumed;/);
    const s = runGate(stale);
    assert.equal(s.status, 1, s.out);
    assert.match(s.out, /\[core-domain-primitive-consumed\] STALE @example-org\/widget-agent :: acme_widget_send/);
    const w = runGate(fresh, ["--write-baseline"]);
    assert.equal(w.status, 0, w.out);
    const written = JSON.parse(readFileSync(join(fresh, "scripts", "audit", "extension-produces-deps-gate.baseline.json"), "utf8"));
    assert.match(written[CDP]["@example-org/widget-agent"].acme_widget_send, /registered by core/);
    assert.equal(runGate(fresh).status, 0);
  } finally {
    for (const root of [ok, stale, fresh]) rmSync(root, { recursive: true, force: true });
  }
});

test("live: an unreadable border-word source is a scanner error, never a pass", () => {
  const root = makeFixtureRoot({
    extensions: {
      "widget-agent": { packageJson: wordConsumerPkg([consume("records_update")]) },
      "acme-connector": { packageJson: wordOwnerPkg },
    },
    baseline: NO_PRODUCES_FINDINGS,
    inventory: wordInventory,
  });
  try {
    rmSync(join(root, "scripts", "audit", "border-words-bridge.json"));
    const res = runGate(root);
    assert.equal(res.status, 2, res.out);
    assert.match(res.out, /border-words-bridge\.json is missing/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("core-domain-primitive-consumed reads the shared word source and tokenizer and names no word", () => {
  const ts = require("typescript");
  const source = readFileSync(GATE_SCRIPT, "utf8");
  const sf = ts.createSourceFile("gate.mjs", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const literals = [];
  const visit = (node) => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) literals.push(node.text);
    else if (ts.isTemplateExpression(node)) literals.push(node.head.text, ...node.templateSpans.map((s) => s.literal.text));
    ts.forEachChild(node, visit);
  };
  visit(sf);
  // Reused, not copied: the words of lib/border-words.mjs, the vendor check's tokenizer.
  assert.ok(literals.includes("./lib/border-words.mjs"), "the gate reads the shared border words");
  assert.ok(literals.includes("./vendor-token-core-gate.mjs"), "the gate splits names with the vendor check's tokenizer");
  assert.ok(literals.includes(CDP), "the gate reports the class by its name");
  const bridge = JSON.parse(readFileSync(join(REPO_ROOT_FOR_TESTS, "scripts/audit/border-words-bridge.json"), "utf8"));
  const words = new Set([...bridge.vendor, ...bridge.domain]);
  assert.deepEqual(literals.filter((l) => words.has(l.toLowerCase())), []);
});

// ---------------------------------------------------------------------------
// core-domain-primitive-consumed, stage 2 (cinatra#4876): the tools a pack's
// FLOW names, in `cinatra/oas.json` at a node's `data.tool` and in a node's
// `metadata.cinatra.tools`, are judged like the declared ones. Before this
// stage the gate read no flow tool, so each test below fails before by
// assertion (except the broken-flow one: pass 1 already parsed the flow fail
// closed).
// ---------------------------------------------------------------------------

/** A flow with one passthrough step naming `stepTool` in `data.tool` and one
 *  model step listing `modelTools` in `metadata.cinatra.tools`. */
const flowNaming = ({ stepTool, modelTools = [] }) => ({
  component_type: "Flow",
  nodes: [
    ...(stepTool
      ? [{ component_type: "ApiNode", id: "step", url: "{{BASE_URL}}/api/agents/passthrough", data: { tool: stepTool } }]
      : []),
    ...(modelTools.length
      ? [{ component_type: "ApiNode", id: "model", url: "{{BASE_URL}}/api/llm-bridge", metadata: { cinatra: { tools: modelTools } } }]
      : []),
  ],
});

test("live: a flow step that names a core tool with a border word fails as core-domain-primitive-consumed", () => {
  const root = makeFixtureRoot({
    extensions: {
      "widget-agent": {
        packageJson: wordConsumerPkg([]),
        oasJson: flowNaming({ stepTool: "acme_widget_send", modelTools: [`${FIXTURE_BRIDGE_WORD}_list`, "records_update"] }),
      },
      "acme-connector": { packageJson: wordOwnerPkg },
    },
    baseline: NO_PRODUCES_FINDINGS,
    inventory: wordInventory,
  });
  try {
    const res = runGate(root);
    assert.equal(res.status, 1, res.out);
    assert.match(
      res.out,
      /\[core-domain-primitive-consumed\] NEW @example-org\/widget-agent :: acme_widget_send — cinatra\/oas\.json data\.tool names .*registered by core.*"acme"/,
    );
    assert.match(
      res.out,
      new RegExp(`\\[core-domain-primitive-consumed\\] NEW @example-org/widget-agent :: ${FIXTURE_BRIDGE_WORD}_list — cinatra/oas\\.json metadata\\.cinatra\\.tools names `),
    );
    assert.doesNotMatch(res.out, /:: records_update/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("live: a core tool named in both the manifest and the flow is ONE core-domain-primitive-consumed finding", () => {
  const root = makeFixtureRoot({
    extensions: {
      "widget-agent": {
        packageJson: wordConsumerPkg([consume("acme_widget_send")]),
        oasJson: flowNaming({ stepTool: "acme_widget_send", modelTools: ["acme_widget_send"] }),
      },
      "acme-connector": { packageJson: wordOwnerPkg },
    },
    baseline: NO_PRODUCES_FINDINGS,
    inventory: wordInventory,
  });
  const listed = makeFixtureRoot({
    extensions: {
      "widget-agent": {
        packageJson: wordConsumerPkg([consume("acme_widget_send")]),
        oasJson: flowNaming({ stepTool: "acme_widget_send" }),
      },
      "acme-connector": { packageJson: wordOwnerPkg },
    },
    baseline: { [CDP]: { "@example-org/widget-agent": { acme_widget_send: "tolerated: the tool moves to its pack" } } },
    inventory: wordInventory,
  });
  try {
    const res = runGate(root);
    assert.equal(res.status, 1, res.out);
    const lines = res.out.split("\n").filter((l) => l.includes(`[${CDP}] NEW`));
    assert.equal(lines.length, 1, res.out);
    assert.match(
      lines[0],
      /package\.json cinatra\.consumes\[0\], cinatra\/oas\.json data\.tool and cinatra\/oas\.json metadata\.cinatra\.tools name the tool "acme_widget_send"/,
    );
    // One listed entry covers the tool wherever the pack names it.
    const ok = runGate(listed);
    assert.equal(ok.status, 0, ok.out);
    assert.match(ok.out, /; 1 core-domain-primitive-consumed;.*; 1 flow tool names read/);
  } finally {
    for (const r of [root, listed]) rmSync(r, { recursive: true, force: true });
  }
});

test("live: a flow that names a core tool with a neutral name passes core-domain-primitive-consumed", () => {
  const root = makeFixtureRoot({
    extensions: {
      "widget-agent": {
        packageJson: wordConsumerPkg([]),
        oasJson: flowNaming({ stepTool: "records_update", modelTools: ["acmeco_read"] }),
      },
      "acme-connector": { packageJson: wordOwnerPkg },
    },
    baseline: NO_PRODUCES_FINDINGS,
    inventory: wordInventory,
  });
  try {
    const res = runGate(root);
    assert.equal(res.status, 0, res.out);
    assert.match(res.out, /0 core-domain-primitive-consumed;.*; 2 flow tool names read/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("live: a pack-owned tool, or a tool with no inventory row, named in a flow is not judged", () => {
  const root = makeFixtureRoot({
    extensions: {
      "widget-agent": {
        packageJson: wordConsumerPkg([], [wordOwnerEdge]),
        oasJson: flowNaming({ stepTool: "acme_owner_tool", modelTools: ["acme_nobody_registers"] }),
      },
      "acme-connector": { packageJson: wordOwnerPkg },
    },
    baseline: NO_PRODUCES_FINDINGS,
    inventory: wordInventory,
  });
  try {
    const res = runGate(root);
    assert.equal(res.status, 0, res.out);
    assert.match(res.out, /0 core-domain-primitive-consumed;.*; 2 flow tool names read/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("live: a flow file that does not parse is a scanner error naming it, never a pass", () => {
  const root = makeFixtureRoot({
    extensions: {
      "widget-agent": { packageJson: wordConsumerPkg([]), oasJson: '{ "nodes": [ { "data": { "tool": ' },
      "acme-connector": { packageJson: wordOwnerPkg },
    },
    baseline: NO_PRODUCES_FINDINGS,
    inventory: wordInventory,
  });
  try {
    const res = runGate(root);
    assert.equal(res.status, 2, res.out);
    assert.match(res.out, /scanner error: .*unreadable JSON at extensions\/example-org\/widget-agent\/cinatra\/oas\.json/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// core-domain-owner-path, stage 3 (cinatra#4876): for a tool a pack declares
// or its flow names, registered by core, the words of the registering file's
// path (the inventory row's `file`) are read; a border word there is a
// finding of its own class. Before this stage the gate read no path word and
// had no such class, so each test below fails before by assertion.
// ---------------------------------------------------------------------------

const COP = "core-domain-owner-path";

/** Core registers neutral-named tools from a path with the declared word, a
 *  path with the bridge word, a path whose segment only CONTAINS the word, a
 *  neutral path, and one tool named and placed with the word. */
const pathInventory = {
  primitives: [
    { primitiveName: "records_list", file: "src/lib/acme/mcp/registry.ts", line: 1, road: "mcp" },
    { primitiveName: "items_read", file: `packages/${FIXTURE_BRIDGE_WORD}-tools/src/mcp/registry.ts`, line: 2, road: "mcp" },
    { primitiveName: "rows_read", file: "src/lib/acmeco/mcp/registry.ts", line: 3, road: "mcp" },
    { primitiveName: "records_update", file: "packages/core-thing/src/mcp/schemas.ts", line: 4, road: "mcp" },
    { primitiveName: "acme_widget_send", file: "src/lib/acme-mcp.ts", line: 5, road: "mcp" },
  ],
};

test("live: a core tool registered from a path with a border word fails as core-domain-owner-path, whatever its name", () => {
  const root = makeFixtureRoot({
    extensions: {
      "widget-agent": {
        packageJson: wordConsumerPkg([consume("records_list"), consume("rows_read")]),
        oasJson: flowNaming({ stepTool: "items_read", modelTools: ["records_update"] }),
      },
      "acme-connector": { packageJson: wordOwnerPkg },
    },
    baseline: NO_PRODUCES_FINDINGS,
    inventory: pathInventory,
  });
  try {
    const res = runGate(root);
    assert.equal(res.status, 1, res.out);
    assert.match(
      res.out,
      /\[core-domain-owner-path\] NEW @example-org\/widget-agent :: records_list — package\.json cinatra\.consumes\[0\] names the tool "records_list", registered by core in src\/lib\/acme\/mcp\/registry\.ts, and that path carries the border word "acme" \(domain\)/,
    );
    assert.match(
      res.out,
      new RegExp(`\\[${COP}\\] NEW @example-org/widget-agent :: items_read — cinatra/oas\\.json data\\.tool names .*"${FIXTURE_BRIDGE_WORD}" \\(domain\\)`),
    );
    // A whole token only (`acmeco` is not `acme`), and a neutral path passes.
    assert.doesNotMatch(res.out, /:: rows_read/);
    assert.doesNotMatch(res.out, /:: records_update/);
    // The name reading does not see these names.
    assert.doesNotMatch(res.out, /\[core-domain-primitive-consumed\] NEW/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("live: a tool whose name and path both carry a word is one item of each class", () => {
  const root = makeFixtureRoot({
    extensions: {
      "widget-agent": { packageJson: wordConsumerPkg([consume("acme_widget_send")]) },
      "acme-connector": { packageJson: wordOwnerPkg },
    },
    baseline: NO_PRODUCES_FINDINGS,
    inventory: pathInventory,
  });
  try {
    const res = runGate(root);
    assert.equal(res.status, 1, res.out);
    const lines = res.out.split("\n");
    assert.equal(lines.filter((l) => l.includes(`[${COP}] NEW @example-org/widget-agent :: acme_widget_send`)).length, 1, res.out);
    assert.equal(lines.filter((l) => l.includes(`[${CDP}] NEW @example-org/widget-agent :: acme_widget_send`)).length, 1, res.out);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("live: a core owning path in a form not read yet is a hard failure, never a pass", () => {
  for (const file of ["src/lib/Records/registry.ts", "src/lib/records_tools/registry.ts", "src/lib/records/registry.js", "/src/lib/records.ts"]) {
    const root = makeFixtureRoot({
      extensions: {
        "widget-agent": { packageJson: wordConsumerPkg([consume("records_list")]) },
        "acme-connector": { packageJson: wordOwnerPkg },
      },
      baseline: NO_PRODUCES_FINDINGS,
      inventory: { primitives: [{ primitiveName: "records_list", file, line: 1, road: "mcp" }] },
    });
    try {
      const res = runGate(root);
      assert.equal(res.status, 1, `${file}: ${res.out}`);
      assert.match(res.out, /path form not read yet/, file);
      const written = runGate(root, ["--write-baseline"]);
      assert.equal(written.status, 1, `${file}: ${written.out}`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("live: a listed core-domain-owner-path entry is tolerated, a STALE one fails, and --write-baseline records a finding", () => {
  const listed = { "@example-org/widget-agent": { records_list: "tolerated: the tool moves to its pack, pin bump pending" } };
  const extensions = {
    "widget-agent": { packageJson: wordConsumerPkg([consume("records_list")]) },
    "acme-connector": { packageJson: wordOwnerPkg },
  };
  const ok = makeFixtureRoot({ extensions, baseline: { [COP]: listed }, inventory: pathInventory });
  const stale = makeFixtureRoot({
    extensions: { ...extensions, "widget-agent": { packageJson: wordConsumerPkg([consume("records_update")]) } },
    baseline: { [COP]: listed },
    inventory: pathInventory,
  });
  const fresh = makeFixtureRoot({ extensions, baseline: NO_PRODUCES_FINDINGS, inventory: pathInventory });
  try {
    const okRun = runGate(ok);
    assert.equal(okRun.status, 0, okRun.out);
    assert.match(okRun.out, /; 1 core-domain-owner-path;/);
    const s = runGate(stale);
    assert.equal(s.status, 1, s.out);
    assert.match(s.out, /\[core-domain-owner-path\] STALE @example-org\/widget-agent :: records_list/);
    const w = runGate(fresh, ["--write-baseline"]);
    assert.equal(w.status, 0, w.out);
    const written = JSON.parse(readFileSync(join(fresh, "scripts", "audit", "extension-produces-deps-gate.baseline.json"), "utf8"));
    assert.match(written[COP]["@example-org/widget-agent"].records_list, /registered by core in src\/lib\/acme\/mcp\/registry\.ts/);
    assert.equal(runGate(fresh).status, 0);
  } finally {
    for (const root of [ok, stale, fresh]) rmSync(root, { recursive: true, force: true });
  }
});

test("live: every core mcp row of a tool name is read, also when a neutral passthrough row comes first", () => {
  const root = makeFixtureRoot({
    extensions: {
      "widget-agent": { packageJson: wordConsumerPkg([consume("records_get")]) },
      "acme-connector": { packageJson: wordOwnerPkg },
    },
    baseline: NO_PRODUCES_FINDINGS,
    inventory: {
      primitives: [
        { primitiveName: "records_get", file: "src/lib/extension-scoped-tools.ts", line: 1, road: "passthrough" },
        { primitiveName: "records_get", file: "src/lib/acme/mcp.ts", line: 2, road: "mcp" },
      ],
    },
  });
  try {
    const res = runGate(root);
    assert.equal(res.status, 1, res.out);
    assert.match(
      res.out,
      /\[core-domain-owner-path\] NEW @example-org\/widget-agent :: records_get — .*registered by core in src\/lib\/acme\/mcp\.ts, and that path carries the border word "acme"/,
    );
    assert.doesNotMatch(res.out, /registered by core in src\/lib\/extension-scoped-tools\.ts/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("live: a core row on another road than mcp is not read by core-domain-owner-path", () => {
  // The passthrough road is read by stage 4 and the register_ctx road by
  // stage 5 (each its own class); see the tests below.
  for (const road of ["a_later_road", undefined]) {
    const row = { primitiveName: "records_get", file: "src/lib/acme/route.ts", line: 1 };
    const root = makeFixtureRoot({
      extensions: {
        "widget-agent": { packageJson: wordConsumerPkg([consume("records_get"), consume("rows_get")]) },
        "acme-connector": { packageJson: wordOwnerPkg },
      },
      baseline: NO_PRODUCES_FINDINGS,
      inventory: {
        primitives: [
          road === undefined ? row : { ...row, road },
          // A path form this stage does not read, on a road it does not read: no failure.
          { primitiveName: "rows_get", file: "src/lib/Acme/route.js", line: 2, ...(road === undefined ? {} : { road }) },
        ],
      },
    });
    try {
      const res = runGate(root);
      assert.equal(res.status, 0, `${road}: ${res.out}`);
      assert.match(res.out, /; 0 core-domain-owner-path;/, String(road));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("live: core-domain-owner-path is seeded once against a base without it, and a removed class fails", () => {
  const extensions = {
    "widget-agent": { packageJson: wordConsumerPkg([consume("records_list")]) },
    "acme-connector": { packageJson: wordOwnerPkg },
  };
  const listed = { "@example-org/widget-agent": { records_list: "seeded with the rule" } };
  const root = makeFixtureRoot({ extensions, baseline: NO_PRODUCES_FINDINGS, inventory: pathInventory });
  const baselinePath = join(root, "scripts", "audit", "extension-produces-deps-gate.baseline.json");
  const { [COP]: _omitted, ...withoutClass } = { ...NO_PRODUCES_FINDINGS, ...EMPTY_TOOL_CLASSES };
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  const env = (ref) => ({ ...NO_BASE_ENV, EXTENSION_PRODUCES_DEPS_BASE: ref });
  try {
    writeJson(baselinePath, withoutClass);
    git("init", "-q");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "t");
    git("add", "-A");
    git("commit", "-qm", "base-without-the-path-class");
    const baseSha = git("rev-parse", "HEAD").trim();
    writeJson(baselinePath, { ...withoutClass, [COP]: listed });
    const seed = runGate(root, [], env(baseSha));
    assert.equal(seed.status, 0, seed.out);
    assert.match(seed.out, /core-domain-owner-path seed: 1 entries/);
    writeJson(baselinePath, withoutClass);
    const removed = runGate(root, [], env(baseSha));
    assert.equal(removed.status, 1, removed.out);
    assert.match(removed.out, /the baseline has no `core-domain-owner-path` map/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// core-domain-passthrough-path, stage 4 (cinatra#4876): for the same tool
// uses, the words of the file of every core inventory row on the
// `passthrough` road (the core file that admits the tool to that road) are
// read; a border word there is a finding of its own class. Before this stage
// the gate read no passthrough row's file and had no such class, so each test
// below fails before by assertion.
// ---------------------------------------------------------------------------

const CPP = "core-domain-passthrough-path";

const passthroughExtensions = (consumes, oasJson) => ({
  "widget-agent": { packageJson: wordConsumerPkg(consumes), ...(oasJson ? { oasJson } : {}) },
  "acme-connector": { packageJson: wordOwnerPkg },
});

/** Core admits neutral-named tools to the passthrough road from a path with
 *  the declared word, one with the bridge word, one whose segment only
 *  CONTAINS the word, and the neutral files the real rows name. */
const passthroughInventory = {
  primitives: [
    { primitiveName: "records_list", file: "src/app/api/acme/passthrough/route.ts", line: 1, road: "passthrough" },
    { primitiveName: "items_read", file: `src/lib/${FIXTURE_BRIDGE_WORD}-scoped-tools.ts`, line: 2, road: "passthrough" },
    { primitiveName: "rows_read", file: "src/lib/acmeco-scoped-tools.ts", line: 3, road: "passthrough" },
    { primitiveName: "records_update", file: "src/app/api/agents/passthrough/route.ts", line: 4, road: "passthrough" },
    { primitiveName: "folder_read", file: "src/lib/run-folder-tools.ts", line: 5, road: "passthrough" },
  ],
};

test("live: a core passthrough row whose file carries a border word fails as core-domain-passthrough-path, whatever the name", () => {
  const root = makeFixtureRoot({
    extensions: passthroughExtensions(
      [consume("records_list"), consume("rows_read")],
      flowNaming({ stepTool: "items_read", modelTools: ["records_update"] }),
    ),
    baseline: NO_PRODUCES_FINDINGS,
    inventory: passthroughInventory,
  });
  try {
    const res = runGate(root);
    assert.equal(res.status, 1, res.out);
    assert.match(
      res.out,
      /\[core-domain-passthrough-path\] NEW @example-org\/widget-agent :: records_list — package\.json cinatra\.consumes\[0\] names the tool "records_list", admitted by core on the passthrough road in src\/app\/api\/acme\/passthrough\/route\.ts, and that path carries the border word "acme" \(domain\)/,
    );
    assert.match(
      res.out,
      new RegExp(`\\[${CPP}\\] NEW @example-org/widget-agent :: items_read — cinatra/oas\\.json data\\.tool names .*"${FIXTURE_BRIDGE_WORD}" \\(domain\\)`),
    );
    // A whole token only (`acmeco` is not `acme`), and a neutral path passes.
    assert.doesNotMatch(res.out, /:: rows_read/);
    assert.doesNotMatch(res.out, /:: records_update/);
    // Neither the name reading nor the mcp path reading sees these rows.
    assert.doesNotMatch(res.out, /\[core-domain-primitive-consumed\] NEW/);
    assert.doesNotMatch(res.out, /\[core-domain-owner-path\] NEW/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("live: a core passthrough row with a neutral file passes core-domain-passthrough-path", () => {
  const root = makeFixtureRoot({
    extensions: passthroughExtensions([consume("records_update"), consume("folder_read")]),
    baseline: NO_PRODUCES_FINDINGS,
    inventory: passthroughInventory,
  });
  try {
    const res = runGate(root);
    assert.equal(res.status, 0, res.out);
    assert.match(res.out, /; 0 core-domain-passthrough-path;/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("live: rows of one name on both roads are each judged by their own stage, and every passthrough row is read", () => {
  const root = makeFixtureRoot({
    extensions: passthroughExtensions([consume("records_get"), consume("rows_get")]),
    baseline: NO_PRODUCES_FINDINGS,
    inventory: {
      primitives: [
        { primitiveName: "records_get", file: "src/lib/acme/mcp.ts", line: 1, road: "mcp" },
        { primitiveName: "records_get", file: `src/lib/${FIXTURE_BRIDGE_WORD}-scoped-tools.ts`, line: 2, road: "passthrough" },
        // Two passthrough rows of one name: a neutral one first, then one with a word.
        { primitiveName: "rows_get", file: "src/lib/extension-scoped-tools.ts", line: 3, road: "passthrough" },
        { primitiveName: "rows_get", file: "src/app/api/acme/route.ts", line: 4, road: "passthrough" },
      ],
    },
  });
  try {
    const res = runGate(root);
    assert.equal(res.status, 1, res.out);
    const lines = res.out.split("\n");
    const cop = lines.filter((l) => l.includes(`[core-domain-owner-path] NEW @example-org/widget-agent :: records_get`));
    const cpp = lines.filter((l) => l.includes(`[${CPP}] NEW @example-org/widget-agent :: records_get`));
    assert.equal(cop.length, 1, res.out);
    assert.equal(cpp.length, 1, res.out);
    assert.match(cop[0], /registered by core in src\/lib\/acme\/mcp\.ts, and that path carries the border word "acme"/);
    assert.doesNotMatch(cop[0], /scoped-tools/);
    assert.match(cpp[0], new RegExp(`passthrough road in src/lib/${FIXTURE_BRIDGE_WORD}-scoped-tools\\.ts, and that path carries the border word "${FIXTURE_BRIDGE_WORD}"`));
    assert.doesNotMatch(cpp[0], /acme\/mcp\.ts/);
    assert.match(res.out, /\[core-domain-passthrough-path\] NEW @example-org\/widget-agent :: rows_get — .*passthrough road in src\/app\/api\/acme\/route\.ts, and that path carries/);
    assert.doesNotMatch(res.out, /:: rows_get — .*extension-scoped-tools/);
    assert.doesNotMatch(res.out, /\[core-domain-owner-path\] NEW @example-org\/widget-agent :: rows_get/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("live: a passthrough-only core tool named with a border word is judged by its name once, not by this class", () => {
  const root = makeFixtureRoot({
    extensions: passthroughExtensions([consume("acme_records_list")]),
    baseline: NO_PRODUCES_FINDINGS,
    inventory: {
      primitives: [{ primitiveName: "acme_records_list", file: "src/app/api/agents/passthrough/route.ts", line: 1, road: "passthrough" }],
    },
  });
  try {
    const res = runGate(root);
    assert.equal(res.status, 1, res.out);
    const lines = res.out.split("\n");
    assert.equal(lines.filter((l) => l.includes(`[${CDP}] NEW @example-org/widget-agent :: acme_records_list`)).length, 1, res.out);
    assert.doesNotMatch(res.out, /\[core-domain-passthrough-path\] NEW/);
    // Listed in the name class, the run is green and this class counts none.
    writeJson(join(root, "scripts", "audit", "extension-produces-deps-gate.baseline.json"), {
      ...NO_PRODUCES_FINDINGS,
      ...EMPTY_TOOL_CLASSES,
      [CDP]: { "@example-org/widget-agent": { acme_records_list: "tolerated: the tool moves to its pack" } },
    });
    const listed = runGate(root);
    assert.equal(listed.status, 0, listed.out);
    assert.match(listed.out, /; 1 core-domain-primitive-consumed; 0 core-domain-owner-path; 0 core-domain-passthrough-path;/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("live: a core passthrough row in a path form not read yet is a hard failure, never a pass", () => {
  for (const file of ["src/app/api/Agents/route.ts", "src/lib/run_folder_tools.ts", "src/lib/run-folder-tools.js", "/src/lib/tools.ts", "src/lib//tools.ts"]) {
    const root = makeFixtureRoot({
      extensions: passthroughExtensions([consume("records_list")]),
      baseline: NO_PRODUCES_FINDINGS,
      inventory: { primitives: [{ primitiveName: "records_list", file, line: 1, road: "passthrough" }] },
    });
    try {
      const res = runGate(root);
      assert.equal(res.status, 1, `${file}: ${res.out}`);
      assert.match(res.out, /records_list" is admitted by core on the passthrough road, and the inventory's path form not read yet/, file);
      const written = runGate(root, ["--write-baseline"]);
      assert.equal(written.status, 1, `${file}: ${written.out}`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("live: core rows on roads other than passthrough and mcp are not read by core-domain-passthrough-path", () => {
  // The register_ctx road is read by stage 5 (its own class); see the tests below.
  for (const road of ["a_later_road", undefined]) {
    const root = makeFixtureRoot({
      extensions: passthroughExtensions([consume("records_get"), consume("rows_get")]),
      baseline: NO_PRODUCES_FINDINGS,
      inventory: {
        primitives: [
          { primitiveName: "records_get", file: "src/app/api/acme/route.ts", line: 1, ...(road === undefined ? {} : { road }) },
          // A path form no stage reads, on a road no stage reads: no failure.
          { primitiveName: "rows_get", file: "src/lib/Acme/route.js", line: 2, ...(road === undefined ? {} : { road }) },
        ],
      },
    });
    try {
      const res = runGate(root);
      assert.equal(res.status, 0, `${road}: ${res.out}`);
      assert.match(res.out, /; 0 core-domain-passthrough-path;/, String(road));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("live: core-domain-passthrough-path is seeded once against a base without it, growth is refused, a shrink passes, a removed class fails", () => {
  const extensions = passthroughExtensions([consume("records_list")]);
  const listed = { "@example-org/widget-agent": { records_list: "seeded with the rule" } };
  const root = makeFixtureRoot({ extensions, baseline: NO_PRODUCES_FINDINGS, inventory: passthroughInventory });
  const baselinePath = join(root, "scripts", "audit", "extension-produces-deps-gate.baseline.json");
  const consumerPath = join(root, "extensions", "example-org", "widget-agent", "package.json");
  const { [CPP]: _omitted, ...withoutClass } = { ...NO_PRODUCES_FINDINGS, ...EMPTY_TOOL_CLASSES };
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  const env = (ref) => ({ ...NO_BASE_ENV, EXTENSION_PRODUCES_DEPS_BASE: ref });
  try {
    writeJson(baselinePath, withoutClass);
    git("init", "-q");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "t");
    git("add", "-A");
    git("commit", "-qm", "base-without-the-passthrough-class");
    const baseSha = git("rev-parse", "HEAD").trim();

    // (a) the introducing change seeds the class once.
    writeJson(baselinePath, { ...withoutClass, [CPP]: listed });
    const seed = runGate(root, [], env(baseSha));
    assert.equal(seed.status, 0, seed.out);
    assert.match(seed.out, /core-domain-passthrough-path seed: 1 entries/);
    git("add", "-A");
    git("commit", "-qm", "seeded");
    const seededSha = git("rev-parse", "HEAD").trim();

    // (b) a NEW listed entry against the seeded base is growth: refused.
    writeJson(consumerPath, wordConsumerPkg([consume("records_list"), consume("items_read")]));
    writeJson(baselinePath, {
      ...withoutClass,
      [CPP]: { "@example-org/widget-agent": { records_list: "seeded with the rule", items_read: "added later" } },
    });
    const grew = runGate(root, [], env(seededSha));
    assert.equal(grew.status, 1, grew.out);
    assert.match(grew.out, /GREW against the base/);
    assert.match(grew.out, /\[core-domain-passthrough-path\] @example-org\/widget-agent :: items_read/);

    // (c) the pack stops using the tools and the entry goes: a shrink passes.
    writeJson(consumerPath, wordConsumerPkg([consume("records_update")]));
    writeJson(baselinePath, { ...withoutClass, [CPP]: {} });
    const shrink = runGate(root, [], env(seededSha));
    assert.equal(shrink.status, 0, shrink.out);
    assert.match(shrink.out, /does not grow against the base/);

    // (d) removing the class (to seed it again later) fails.
    writeJson(baselinePath, withoutClass);
    const removed = runGate(root, [], env(seededSha));
    assert.equal(removed.status, 1, removed.out);
    assert.match(removed.out, /the baseline has no `core-domain-passthrough-path` map/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// core-domain-register-ctx-path, stage 5 (cinatra#4876): the inventory's
// `register_ctx` road (cinatra#4895) holds the tools a file registers in
// `export function register(ctx)`. A row under `extensions/` is the pack's own
// registration (owner = that pack, no path class reads it); a row of a core
// file is judged by the words of its file, its own class. Before this stage
// the gate had no such class and read no register_ctx row's file, so the
// first three tests below fail before by assertion; the fourth fails before
// on its class count line only (its owner assertions pin existing behaviour).
// ---------------------------------------------------------------------------

const CRP = "core-domain-register-ctx-path";

/** Core registers neutral-named tools in register(ctx) from a path with the
 *  declared word, one with the bridge word, one whose segment only CONTAINS
 *  the word, and a neutral file. */
const registerCtxInventory = {
  primitives: [
    { primitiveName: "records_list", file: "packages/acme/src/register.ts", line: 1, road: "register_ctx" },
    { primitiveName: "items_read", file: `src/lib/${FIXTURE_BRIDGE_WORD}/register.ts`, line: 2, road: "register_ctx" },
    { primitiveName: "rows_read", file: "packages/acmeco-tools/src/register.ts", line: 3, road: "register_ctx" },
    { primitiveName: "records_update", file: "packages/run-tools/src/register.ts", line: 4, road: "register_ctx" },
  ],
};

test("live: a core register_ctx row whose file carries a border word fails as core-domain-register-ctx-path, whatever the name", () => {
  const root = makeFixtureRoot({
    extensions: passthroughExtensions(
      [consume("records_list"), consume("rows_read")],
      flowNaming({ stepTool: "items_read", modelTools: ["records_update"] }),
    ),
    baseline: NO_PRODUCES_FINDINGS,
    inventory: registerCtxInventory,
  });
  try {
    const res = runGate(root);
    assert.equal(res.status, 1, res.out);
    assert.match(
      res.out,
      /\[core-domain-register-ctx-path\] NEW @example-org\/widget-agent :: records_list — package\.json cinatra\.consumes\[0\] names the tool "records_list", registered by core in register\(ctx\) in packages\/acme\/src\/register\.ts, and that path carries the border word "acme" \(domain\)/,
    );
    assert.match(
      res.out,
      new RegExp(`\\[${CRP}\\] NEW @example-org/widget-agent :: items_read — cinatra/oas\\.json data\\.tool names .*"${FIXTURE_BRIDGE_WORD}" \\(domain\\)`),
    );
    // A whole token only (`acmeco` is not `acme`), and a neutral path passes.
    assert.doesNotMatch(res.out, /:: rows_read/);
    assert.doesNotMatch(res.out, /:: records_update/);
    // No other class reads these rows: not the name, not the mcp or passthrough paths.
    assert.doesNotMatch(res.out, /\[core-domain-primitive-consumed\] NEW/);
    assert.doesNotMatch(res.out, /\[core-domain-owner-path\] NEW/);
    assert.doesNotMatch(res.out, /\[core-domain-passthrough-path\] NEW/);
    // Listed with a reason, the run is green and the class counts two.
    writeJson(join(root, "scripts", "audit", "extension-produces-deps-gate.baseline.json"), {
      ...NO_PRODUCES_FINDINGS,
      ...EMPTY_TOOL_CLASSES,
      [CRP]: { "@example-org/widget-agent": { items_read: "tolerated: moves to its pack", records_list: "tolerated: moves to its pack" } },
    });
    const listed = runGate(root);
    assert.equal(listed.status, 0, listed.out);
    assert.match(listed.out, /; 0 core-domain-passthrough-path; 2 core-domain-register-ctx-path;/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("live: a core register_ctx row in a path form not read yet is a hard failure, never a pass", () => {
  for (const file of ["packages/acme-tools/src/register.tsx", "src/lib/register.js", "packages/Tools/src/register.ts", "src/lib/run_tools/register.ts", "/src/register.ts"]) {
    const root = makeFixtureRoot({
      extensions: passthroughExtensions([consume("records_list")]),
      baseline: NO_PRODUCES_FINDINGS,
      inventory: { primitives: [{ primitiveName: "records_list", file, line: 1, road: "register_ctx" }] },
    });
    try {
      const res = runGate(root);
      assert.equal(res.status, 1, `${file}: ${res.out}`);
      assert.match(res.out, /records_list" is registered by core in register\(ctx\), and the inventory's path form not read yet/, file);
      const written = runGate(root, ["--write-baseline"]);
      assert.equal(written.status, 1, `${file}: ${written.out}`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("live: core-domain-register-ctx-path is seeded once against a base without it, growth is refused, a shrink passes, a removed class fails", () => {
  const extensions = passthroughExtensions([consume("records_list")]);
  const listed = { "@example-org/widget-agent": { records_list: "seeded with the rule" } };
  const root = makeFixtureRoot({ extensions, baseline: NO_PRODUCES_FINDINGS, inventory: registerCtxInventory });
  const baselinePath = join(root, "scripts", "audit", "extension-produces-deps-gate.baseline.json");
  const consumerPath = join(root, "extensions", "example-org", "widget-agent", "package.json");
  const { [CRP]: _omitted, ...withoutClass } = { ...NO_PRODUCES_FINDINGS, ...EMPTY_TOOL_CLASSES };
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  const env = (ref) => ({ ...NO_BASE_ENV, EXTENSION_PRODUCES_DEPS_BASE: ref });
  try {
    writeJson(baselinePath, withoutClass);
    git("init", "-q");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "t");
    git("add", "-A");
    git("commit", "-qm", "base-without-the-register-ctx-class");
    const baseSha = git("rev-parse", "HEAD").trim();

    // (a) the introducing change seeds the class once.
    writeJson(baselinePath, { ...withoutClass, [CRP]: listed });
    const seed = runGate(root, [], env(baseSha));
    assert.equal(seed.status, 0, seed.out);
    assert.match(seed.out, /core-domain-register-ctx-path seed: 1 entries/);
    git("add", "-A");
    git("commit", "-qm", "seeded");
    const seededSha = git("rev-parse", "HEAD").trim();

    // (b) a NEW listed entry against the seeded base is growth: refused.
    writeJson(consumerPath, wordConsumerPkg([consume("records_list"), consume("items_read")]));
    writeJson(baselinePath, {
      ...withoutClass,
      [CRP]: { "@example-org/widget-agent": { records_list: "seeded with the rule", items_read: "added later" } },
    });
    const grew = runGate(root, [], env(seededSha));
    assert.equal(grew.status, 1, grew.out);
    assert.match(grew.out, /GREW against the base/);
    assert.match(grew.out, /\[core-domain-register-ctx-path\] @example-org\/widget-agent :: items_read/);

    // (c) the pack stops using the tools and the entry goes: a shrink passes.
    writeJson(consumerPath, wordConsumerPkg([consume("records_update")]));
    writeJson(baselinePath, { ...withoutClass, [CRP]: {} });
    const shrink = runGate(root, [], env(seededSha));
    assert.equal(shrink.status, 0, shrink.out);
    assert.match(shrink.out, /does not grow against the base/);

    // (d) removing the class (to seed it again later) fails.
    writeJson(baselinePath, withoutClass);
    const removed = runGate(root, [], env(seededSha));
    assert.equal(removed.status, 1, removed.out);
    assert.match(removed.out, /the baseline has no `core-domain-register-ctx-path` map/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("live: a pack's own register_ctx row is owned by that pack and read by no path class", () => {
  // The real shape on main: a pack tool with an mcp row and a register_ctx
  // row, both under the pack's directory, whose path and name carry its word.
  const inventory = {
    primitives: [
      { primitiveName: "acme_send", file: "extensions/example-org/acme-connector/src/mcp/module.ts", line: 1, road: "mcp" },
      { primitiveName: "acme_send", file: "extensions/example-org/acme-connector/src/register.ts", line: 2, road: "register_ctx" },
      { primitiveName: "acme_only_ctx", file: "extensions/example-org/acme-connector/src/register.ts", line: 3, road: "register_ctx" },
    ],
  };
  const make = (deps) =>
    makeFixtureRoot({
      extensions: {
        "widget-agent": { packageJson: wordConsumerPkg([consume("acme_send"), consume("acme_only_ctx")], deps) },
        "acme-connector": { packageJson: wordOwnerPkg },
      },
      baseline: NO_PRODUCES_FINDINGS,
      inventory,
    });
  const undeclared = make([]);
  const declared = make([wordOwnerEdge]);
  try {
    // Without the dependency: the tool-owner rule names the pack (not core,
    // not "owner not recorded"); no core-domain class fires.
    const res = runGate(undeclared);
    assert.equal(res.status, 1, res.out);
    assert.match(res.out, /\[undeclaredToolOwnerDeps\] NEW @example-org\/widget-agent :: acme_only_ctx — .*registered by @example-org\/acme-connector \(extensions\/example-org\/acme-connector\/src\/register\.ts\)/);
    assert.match(res.out, /\[undeclaredToolOwnerDeps\] NEW @example-org\/widget-agent :: acme_send — .*registered by @example-org\/acme-connector/);
    assert.doesNotMatch(res.out, /\[core-domain-[a-z-]+\] NEW/);
    assert.doesNotMatch(res.out, /owner not recorded/);
    assert.doesNotMatch(res.out, /more than one owner/);
    // With the dependency declared: green, and every core-domain class counts none.
    const ok = runGate(declared);
    assert.equal(ok.status, 0, ok.out);
    assert.match(ok.out, /0 undeclaredToolOwnerDeps; 0 core-domain-primitive-consumed; 0 core-domain-owner-path; 0 core-domain-passthrough-path; 0 core-domain-register-ctx-path;/);
  } finally {
    rmSync(undeclared, { recursive: true, force: true });
    rmSync(declared, { recursive: true, force: true });
  }
});
