import "server-only";

// VERBATIM executor for SIGNED MATERIALIZATION PLANS (cinatra#181 — library
// dependency closure, host side).
//
// The plan is the publish-time LOCKED description of an extension's npm
// LIBRARY dependency closure (see `extension-materialization-plan-core.ts`,
// the pure half of this split). This module is the server-only IO half: it
// executes a PARSED + VALIDATED plan against an extracted (NOT yet published)
// extension package dir — pure unpack-to-path operations building an
// npm-style NESTED `node_modules` of real directories. ZERO resolver
// decisions: every node's bytes are pinned by per-node sha512 SRI and every
// placement path is pinned by the plan (Node's default file:// resolution
// then works unchanged at runtime — the loader needs no plan knowledge).
//
// Invoked ONLY from `materializePackageToStore` (step 4.7 — after the
// built-artifacts gate, BEFORE the step-5 content hash, so the content hash
// and the install trust anchor cover the POST-closure tree automatically).
//
// TRUST: the executor RE-DERIVES the closureHash from the threaded plan and
// refuses a caller-threading mismatch (defense in depth — the pipeline
// verified the v2 signature against its own recomputation, but the executor
// never trusts that the caller threaded the same plan).
//
// REFUSAL BATTERY (every refusal throws `MaterializationExecutorError`,
// fail-closed, test-pinned):
//   - closureHash mismatch (caller threading);
//   - per-node SRI mismatch over the fetched bytes;
//   - tar-header-level entry-type filter: ONLY File + Directory entries are
//     accepted — SymbolicLink, Link (HARDLINK — `lstat`-based walks cannot
//     catch these, the header is the only reliable refusal point),
//     CharacterDevice, BlockDevice, FIFO, and anything else are refused for
//     EVERY plan-node tarball (the materializer applies the same filter to
//     the extension tarball itself);
//   - `node_modules` path segments INSIDE a node tarball (bundled deps in
//     library tarballs are refused in plan format v1 — the plan, not the
//     tarball, is the only closure authority);
//   - lifecycle scripts (preinstall/install/postinstall/prepare) in a node's
//     package.json — the installer NEVER executes package code;
//   - native addons: any `*.node` file, a `binding.gyp`, or
//     node-gyp/node-pre-gyp/prebuild-install in ANY script — native builds
//     are install-time code execution and platform-dependent bytes (both
//     banned; determinism would also break);
//   - extracted package.json name/version differing from the plan node;
//   - placement target already exists (collision = malformed plan; the plan
//     guarantees unique placements, so a pre-existing dir is tampering or a
//     plan bug — never overwrite);
//   - total fetched tarball bytes above the per-package cap.
//
// FETCH SEAM: per-node fetches ride the SAME injected `fetchTarball` seam as
// the root extension tarball (`MaterializeDeps.fetchTarball`) — a gatekept
// (broker/token-authorized) install fetches its plan nodes through the SAME
// broker grant and identity, never around it.

import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { createGunzip } from "node:zlib";
import * as tar from "tar";
import { checksumHolds, hasLinkName, hidesInName, POSIX_MAGIC } from "../../packages/extensions/check/src/read-tarball.mjs";
import {
  computeClosureHash,
  planExecutionOrder,
  type MaterializationPlan,
  type MaterializationPlanNode,
} from "@/lib/extension-materialization-plan-core";
import { sriMatches } from "@/lib/extension-package-store-core";
import { atomicReplaceDir, isAcceptedTarEntryType } from "@/lib/fs-safety";
import type { FetchTarball } from "@/lib/extension-package-store";

/** Thrown for EVERY executor refusal — callers fail closed. */
export class MaterializationExecutorError extends Error {
  constructor(message: string) {
    super(`[materialization-executor] ${message}`);
    this.name = "MaterializationExecutorError";
  }
}

/** Hard cap on the SUM of fetched plan-node tarball bytes per package. */
export const MAX_PLAN_TOTAL_TARBALL_BYTES = 256 * 1024 * 1024; // 256 MiB

/**
 * Per-node UNPACKED caps: the compressed-byte cap
 * alone admits a decompression bomb — a tiny gzip tarball can declare a huge
 * tree that the step-5 content hash would then read into memory. Caps are
 * enforced AT THE TAR HEADER (declared entry sizes/counts) during streaming
 * extraction, before the offending bytes land on disk.
 */
export const MAX_PLAN_NODE_UNPACKED_BYTES = 64 * 1024 * 1024; // 64 MiB per node
export const MAX_PLAN_NODE_ENTRIES = 10_000; // files+dirs per node

/** Max individual violations carried into a refusal message (detail bound). */
const MAX_REPORTED_VIOLATIONS = 20;

/** The lifecycle scripts the installer refuses (it never executes package code). */
const REFUSED_LIFECYCLE_SCRIPTS = ["preinstall", "install", "postinstall", "prepare"] as const;

/** Script-text markers of native-addon build tooling (refused wholesale). */
const NATIVE_BUILD_TOOL_RE = /\b(node-gyp|node-pre-gyp|prebuild-install)\b/;

// The accepted tar entry-type allowlist (File/Directory only; every symlink /
// hardlink / device / FIFO header is refused) now lives in the consolidated
// `@/lib/fs-safety` module (cinatra#798) behind the `isAcceptedTarEntryType`
// predicate, so no importer can widen the accepted set.

/**
 * Extract a tarball buffer into `destDir` (npm layout: the leading `package/`
 * segment is stripped) with the HARDENED, fail-closed filter:
 *   - entry types: ONLY File + Directory (tar-header-level — see above);
 *   - `forbidNodeModules`: any `node_modules` path segment inside the tarball
 *     is refused (plan-node tarballs must not carry bundled deps);
 *   - no part that two versions of the library read in two ways (see
 *     `findUnevenPart`);
 *   - no lifecycle scripts are ever executed (tar.x never does);
 *   - `..` and absolute entry paths are stripped/refused by node-tar itself.
 * Violations are COLLECTED during streaming and thrown AFTER extraction
 * returns (the offending entries were skipped, nothing of them written), so
 * one refusal message can name every violation.
 */
export async function extractTarballHardened(input: {
  bytes: Buffer;
  destDir: string;
  /** Label for refusal messages (e.g. `name@version`). */
  label: string;
  /** Refuse `node_modules` segments inside the tarball (plan nodes: true). */
  forbidNodeModules: boolean;
  /**
   * Optional UNPACKED caps, enforced at the tar header during streaming
   * (declared sizes/entry counts). The plan-node executor always passes them;
   * the extension-tarball path omits them (its size profile is the existing,
   * unchanged contract).
   */
  caps?: { maxUnpackedBytes: number; maxEntries: number };
}): Promise<void> {
  const tmpRoot = await mkdtemp(path.join(tmpdir(), "cinatra-plan-node-tgz-"));
  const violations: string[] = [];
  let suppressedViolations = 0;
  let declaredBytes = 0;
  let entryCount = 0;
  let capBreached: string | null = null;
  try {
    const tgzPath = path.join(tmpRoot, "node.tgz");
    await writeFile(tgzPath, input.bytes);
    await tar.x({
      file: tgzPath,
      cwd: input.destDir,
      strip: 1,
      filter: (entryPath, entry) => {
        // Once a cap is breached, skip EVERYTHING (fail-closed; one message).
        if (capBreached) return false;
        // Caps count EVERY header — including entries the type/node_modules
        // checks below will skip (a tarball of a
        // million symlink headers must hit the entry cap, not stream on).
        if (input.caps) {
          entryCount += 1;
          declaredBytes += Number((entry as { size?: unknown }).size ?? 0) || 0;
          if (entryCount > input.caps.maxEntries) {
            capBreached = `more than ${input.caps.maxEntries} entries`;
            return false;
          }
          if (declaredBytes > input.caps.maxUnpackedBytes) {
            capBreached = `declared unpacked size above ${input.caps.maxUnpackedBytes} bytes`;
            return false;
          }
        }
        const entryType = String((entry as { type?: unknown }).type ?? "Unknown");
        if (!isAcceptedTarEntryType(entryType)) {
          // Bounded detail: refusal is already certain — keep the message O(1).
          if (violations.length < MAX_REPORTED_VIOLATIONS) violations.push(`${entryType} entry "${entryPath}"`);
          else suppressedViolations += 1;
          return false;
        }
        if (input.forbidNodeModules && entryPath.split("/").includes("node_modules")) {
          if (violations.length < MAX_REPORTED_VIOLATIONS) violations.push(`node_modules segment in entry "${entryPath}"`);
          else suppressedViolations += 1;
          return false;
        }
        return true;
      },
    });
  } finally {
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined);
  }
  if (capBreached) {
    throw new MaterializationExecutorError(
      `${input.label}: refused tarball — ${capBreached} (decompression-bomb cap, fail-closed)`,
    );
  }
  if (violations.length > 0) {
    const suppressed = suppressedViolations > 0 ? ` (+${suppressedViolations} more)` : "";
    throw new MaterializationExecutorError(
      `${input.label}: refused tarball entr${violations.length === 1 && suppressedViolations === 0 ? "y" : "ies"} — ` +
        `${violations.join("; ")}${suppressed}. Only regular files and directories are accepted ` +
        `(symlinks/hardlinks/devices are escape vectors${input.forbidNodeModules ? "; bundled node_modules inside a plan-node tarball is refused in plan format v1" : ""}).`,
    );
  }
  const uneven = await findUnevenPart(input.bytes);
  if (uneven) throw new MaterializationExecutorError(`${input.label}: refused tarball — it has ${uneven}`);
}

/**
 * The post-extraction per-node refusal battery (everything that needs the
 * extracted tree): plan-identity check, lifecycle scripts, native addons.
 * Symlinks/hardlinks/devices were already refused at the tar header.
 */
async function assertNodeTreeSafe(nodeDir: string, node: MaterializationPlanNode): Promise<void> {
  const label = `plan node ${node.name}@${node.version} (${node.placementPath})`;

  // (finding 10) the extracted package's OWN manifest must agree with the plan
  // node — a registry serving renamed/re-versioned bytes under a matching
  // digest is a plan/registry inconsistency the executor refuses.
  const pkgRaw = await readFile(path.join(nodeDir, "package.json"), "utf8").catch(() => null);
  if (!pkgRaw) {
    throw new MaterializationExecutorError(`${label}: extracted tarball has no package.json`);
  }
  let pkg: Record<string, unknown>;
  try {
    pkg = JSON.parse(pkgRaw) as Record<string, unknown>;
  } catch {
    throw new MaterializationExecutorError(`${label}: extracted package.json is not valid JSON`);
  }
  if (pkg.name !== node.name || pkg.version !== node.version) {
    throw new MaterializationExecutorError(
      `${label}: extracted package.json identifies as ` +
        `${JSON.stringify(pkg.name)}@${JSON.stringify(pkg.version)} — must equal the plan node exactly`,
    );
  }

  // Lifecycle scripts + native build tooling in ANY script value.
  const scripts = pkg.scripts;
  if (scripts && typeof scripts === "object" && !Array.isArray(scripts)) {
    const scriptEntries = Object.entries(scripts as Record<string, unknown>);
    const lifecycle = scriptEntries.filter(([k]) => (REFUSED_LIFECYCLE_SCRIPTS as readonly string[]).includes(k));
    if (lifecycle.length > 0) {
      throw new MaterializationExecutorError(
        `${label}: declares lifecycle script(s) ${lifecycle.map(([k]) => k).join(", ")} — the installer ` +
          `NEVER executes package code (the security-hardening rule); libraries with install hooks are refused.`,
      );
    }
    const nativeTooling = scriptEntries.filter(
      ([, v]) => typeof v === "string" && NATIVE_BUILD_TOOL_RE.test(v),
    );
    if (nativeTooling.length > 0) {
      throw new MaterializationExecutorError(
        `${label}: script(s) ${nativeTooling.map(([k]) => k).join(", ")} invoke native-addon build tooling ` +
          `(node-gyp/node-pre-gyp/prebuild-install) — native addons are refused (install-time code execution + ` +
          `platform-dependent bytes).`,
      );
    }
  }

  // Native-addon artifacts anywhere in the tree: `*.node` binaries and
  // `binding.gyp` build manifests.
  await (async function walk(current: string, rel: string): Promise<void> {
    const entries = await readdir(current, { withFileTypes: true });
    for (const e of entries) {
      const entryRel = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        await walk(path.join(current, e.name), entryRel);
      } else if (e.name.endsWith(".node") || e.name === "binding.gyp") {
        throw new MaterializationExecutorError(
          `${label}: contains native-addon artifact "${entryRel}" — native addons are refused ` +
            `(platform-dependent bytes break byte-determinism; loading them is unaudited host code).`,
        );
      }
    }
  })(nodeDir, "");
}

export type ExecuteMaterializationPlanInput = {
  /** The PARSED + VALIDATED plan (`parseMaterializationPlan` output). */
  plan: MaterializationPlan;
  /**
   * The closureHash the pipeline verified the v2 signature against. The
   * executor RE-DERIVES the hash from `plan` and refuses a mismatch — it
   * never trusts that the caller threaded the same plan it verified.
   */
  expectedClosureHash: string;
  /** The extracted (NOT yet published) extension package dir to build into. */
  packageDir: string;
  /** The extension package name (refusal messages only). */
  packageName: string;
};

export type ExecuteMaterializationPlanDeps = {
  /**
   * The SAME injected tarball-fetch seam the root extension tarball used
   * (broker/token identity included) — REQUIRED, no default: defaulting here
   * could silently route a gatekept install's node fetches around the broker.
   */
  fetchTarball: FetchTarball;
};

export type ExecutedMaterializationPlan = {
  closureHash: string;
  nodesPlaced: number;
  totalTarballBytes: number;
};

/**
 * Execute the plan VERBATIM against `packageDir`: for every node, in
 * parents-before-children order — fetch via the injected seam, SRI-verify the
 * exact bytes, extract HARDENED into a temp dir, run the per-node refusal
 * battery, and rename into the exact `placementPath`. On ANY refusal the
 * temp state is cleaned and the error propagates — the materializer's
 * temp-dir lifecycle discards the partially-built package dir (nothing was
 * published).
 */
export async function executeMaterializationPlan(
  input: ExecuteMaterializationPlanInput,
  deps: ExecuteMaterializationPlanDeps,
): Promise<ExecutedMaterializationPlan> {
  const { plan, packageDir, packageName } = input;

  const closureHash = computeClosureHash(plan);
  if (closureHash !== input.expectedClosureHash) {
    throw new MaterializationExecutorError(
      `${packageName}: threaded plan's closureHash ${closureHash.slice(0, 16)}… does not equal the ` +
        `verified expected hash ${input.expectedClosureHash.slice(0, 16)}… — refusing to execute ` +
        `(the executor never trusts caller threading).`,
    );
  }

  let totalTarballBytes = 0;
  const order = planExecutionOrder(plan);
  for (const node of order) {
    const label = `plan node ${node.name}@${node.version} (${node.placementPath})`;

    // Fetch through the SAME seam (broker identity preserved) + re-verify.
    const { bytes } = await deps.fetchTarball({
      packageName: node.name,
      packageVersion: node.version,
      expectedIntegrity: node.integrity,
    });
    if (!sriMatches(bytes, node.integrity)) {
      throw new MaterializationExecutorError(
        `${label}: fetched tarball does not match the plan's integrity ${node.integrity} — refusing`,
      );
    }
    totalTarballBytes += bytes.byteLength;
    if (totalTarballBytes > MAX_PLAN_TOTAL_TARBALL_BYTES) {
      throw new MaterializationExecutorError(
        `${packageName}: plan-node tarballs exceed the ${MAX_PLAN_TOTAL_TARBALL_BYTES}-byte total cap ` +
          `at ${label} — refusing (fail-closed)`,
      );
    }

    // Hardened extract into a temp sibling, battery, then rename into place.
    const tmpRoot = await mkdtemp(path.join(tmpdir(), "cinatra-plan-node-"));
    try {
      const nodeDir = path.join(tmpRoot, "pkg");
      await mkdir(nodeDir, { recursive: true });
      await extractTarballHardened({
        bytes,
        destDir: nodeDir,
        label,
        forbidNodeModules: true,
        caps: { maxUnpackedBytes: MAX_PLAN_NODE_UNPACKED_BYTES, maxEntries: MAX_PLAN_NODE_ENTRIES },
      });
      await assertNodeTreeSafe(nodeDir, node);

      // Placement: the plan-core grammar guarantees `placementPath` is a safe
      // `node_modules/<pkg>` chain (no `..`/absolute/NUL by construction);
      // resolve + containment re-check as defense in depth.
      const target = path.resolve(packageDir, node.placementPath);
      const rootResolved = path.resolve(packageDir);
      if (target !== rootResolved && !target.startsWith(rootResolved + path.sep)) {
        throw new MaterializationExecutorError(
          `${label}: placement resolves outside the package dir — refusing`,
        );
      }
      let targetExists = false;
      try {
        await lstat(target);
        targetExists = true;
      } catch {
        targetExists = false;
      }
      if (targetExists) {
        throw new MaterializationExecutorError(
          `${label}: placement target already exists — a collision is a malformed plan or a tampered ` +
            `tarball (the extension tarball must not pre-create plan placements); refusing, never overwriting`,
        );
      }
      await mkdir(path.dirname(target), { recursive: true });
      // Promote the staged node dir into place. `nodeDir` is under `mkdtemp(tmpdir())`
      // (OS temp) while `target` is under the `/data` extension store — a bare
      // `rename` throws EXDEV across that mount boundary and crash-loops
      // install/boot (cinatra#873, same class as cinatra#846). Route through the
      // shared EXDEV-safe primitive (cinatra#798) exactly like the sibling
      // `extension-package-store.ts` publish move: intra-fs rename fast path, and on
      // EXDEV a copy → verify → atomic intra-fs swap → drop-source fallback. The
      // target is guaranteed absent (the collision refusal above), so this is a pure
      // move — no prior-dir backup path is taken.
      await atomicReplaceDir(nodeDir, target);
    } finally {
      await rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  return { closureHash, nodesPlaced: order.length, totalTarballBytes };
}

// ---------------------------------------------------------------------------
// Archives that two versions of the library read in two ways
// ---------------------------------------------------------------------------

// Two versions of the tar library read packages here: the one this code calls, and
// the older one inside pacote. They read some archives in two ways: a header that
// only one of them takes, or a name that only one of them uses. What is checked
// with one and unpacked with the other could then be two different packages, so an
// archive with such a part is refused. A submission to the marketplace refuses the
// same archives.

const BLOCK = 512;
// The limit of the library.
const MAX_RATIO = 1000;
// One version leaves out an entry with a longer name, the other has no such limit.
const MAX_NAME = 32768;
// Cuts tried in one archive. Only a line with a wrong length needs any.
const MAX_CUTS = 10_000;
const STRAY_LINK_NAME = "a link name on an entry that is no link";
const TWO_READINGS = "an extended header with two readings";
const LINK_TYPES = ["1", "2"];
const EXTENDED_TYPES = ["x", "X", "g"];
// What can be unpacked: an extended header before it is about it in both versions.
const FILE_TYPES = ["0", "\0", "1", "2", "3", "4", "5", "6", "7", "D"];

function unevenHeader(block: Buffer): string | null {
  if (!checksumHolds(block)) return "a header that is damaged";
  const type = block.toString("latin1", 156, 157);
  // One version leaves a sparse file out; the other reads the blocks behind it as its map.
  if (type === "S") return "an entry of a type that is not read";
  // One version leaves out such a header, also one that tells about an entry.
  if (block[0] === 0 && !FILE_TYPES.includes(type)) return "a header without a name";
  if (hidesInName(block)) return "bytes behind the end of a name";
  if (!LINK_TYPES.includes(type)) {
    if (hasLinkName(block)) return STRAY_LINK_NAME;
  } else if (block[157] === 0) {
    // One version leaves such a link out and gives its extended header to the next entry.
    return "a link without a link name of its own";
  }
  const magic = block.toString("latin1", 257, 265);
  // The prefix of the name under such a mark is read by one of them only.
  if (magic.startsWith("ustar\0") && magic !== POSIX_MAGIC && block.subarray(345, 500).some((byte) => byte !== 0)) {
    return "a name prefix under an unknown mark";
  }
  // Octal digits, nothing at all (the label of a volume), or the binary form, which
  // `checksumHolds` has read.
  if (block[124] < 0x80 && !/^(?: *[0-7]+[ \0]*|\0+)$/.test(block.toString("latin1", 124, 136))) return "a size that is no number";
  return null;
}

// One version turns content into text piece by piece. Each piece has at least one
// block, and its end can be inside a character, which is then no longer that character.
const inCharacter = (byte: number) => (byte & 0xc0) === 0x80;

// Both versions end a name at its first NUL; one of them keeps what stands behind a
// line break there. An empty name is no name for one of them.
// Looked up in two steps: one pattern for both takes too long on a name of many NULs.
function evenName(name: string): boolean {
  const nul = name.indexOf("\0");
  const end = nul === -1 ? name.length : nul;
  return end > 0 && end <= MAX_NAME && !/[\n\r\u2028\u2029]/.test(name.slice(end));
}

interface Given {
  path?: string;
  size?: number;
  linkpath?: string;
}

// A record without its length. `end` is what stands behind the NUL that ends a value.
function keyAndValue(record: string, end: RegExp): Given {
  const [key, ...rest] = record.split("=");
  const value = rest.join("=").replace(end, "");
  if (key === "size") return Number(value) >= 0 ? { size: Number(value) } : {};
  return key === "path" || key === "linkpath" ? { [key]: value } : {};
}

// The records of an extended header by their lengths, as the format defines them:
// length, blank, key, "=", value, line break. A NUL in place of a length ends them.
function readByLength(body: Buffer): Given | null {
  const given: Given = {};
  for (let at = 0; at < body.length && body[at] !== 0; ) {
    const blank = body.indexOf(" ", at);
    const length = Number(body.toString("latin1", at, blank));
    if (!(length > 0)) return null;
    Object.assign(given, keyAndValue(body.toString("utf8", blank + 1, at + length - 1), /\0[^]*/));
    at += length;
  }
  return given;
}

// What the version reading line by line can take from one line: a line counts when it
// starts with its own length. First the whole line, then one reading for each place
// where its text can be cut. Null when it is so long that it can be cut twice, and it
// could count then, or when `cuts`, the number for the archive, is used up.
function readLine(line: Buffer, at: number, keys: Set<string>, cuts: { left: number }): Given[] | null {
  const read = (text: string) => {
    const length = parseInt(text, 10);
    return length === Buffer.byteLength(text) + 1 ? keyAndValue(text.slice(`${length} `.length), /\0.*/) : {};
  };
  const text = line.toString("utf8");
  const length = parseInt(text, 10);
  const all = [read(text)];
  // A cut character becomes up to four marks of three bytes, so the text gets longer by
  // at most eight bytes for each cut. A line that cannot count then is not cut.
  const more = length - Buffer.byteLength(text) - 1;
  if (!(more >= 0 && more <= 8 * (1 + Math.floor(line.length / BLOCK))) || !keys.has(text.slice(`${length} `.length).split("=", 1)[0])) return all;
  for (let cut = Math.max(1, BLOCK - at); cut < line.length; cut++) {
    if (!inCharacter(line[cut])) continue;
    // With its own length it no longer counts once it is cut.
    if (more === 0) return [...all, {}];
    if (line.length > BLOCK || cuts.left-- <= 0) return null;
    all.push(read(line.toString("utf8", 0, cut) + line.toString("utf8", cut)));
  }
  return all;
}

// Every value that the same header can come to when it is read line by line. The last
// line with a key decides, so the lines are read from the end.
function readByLine(body: Buffer, cuts: { left: number }): Record<keyof Given, Set<string | number | undefined>> | null {
  type Values = Set<string | number | undefined>;
  const values = { path: new Set() as Values, size: new Set() as Values, linkpath: new Set() as Values };
  const open = new Set(Object.keys(values) as (keyof Given)[]);
  for (let end = body.length; end > 0 && open.size > 0; ) {
    const start = body.lastIndexOf("\n", end - 1) + 1;
    const all = readLine(body.subarray(start, end), start, open, cuts);
    if (!all) return null;
    for (const key of open) {
      for (const given of all) if (key in given) values[key].add(given[key]);
      if (all.every((given) => key in given)) open.delete(key);
    }
    end = start - 1;
  }
  for (const key of open) values[key].add(undefined);
  return values;
}

// What an extended header gives in both readings, or null when that is not clear.
function readRecords(body: Buffer, cuts: { left: number }) {
  const given = readByLength(body);
  const byLine = readByLine(body, cuts);
  // An empty name is no name for one of them.
  if (!given || !byLine || given.path === "" || (given.path?.length ?? 0) > MAX_NAME) return null;
  return { given, byLine, link: [given.linkpath, ...byLine.linkpath].some(Boolean) };
}

/**
 * The first part of an archive that is not read in one way only, or null.
 *
 * Call it after the library has read the archive without an error. The library stops
 * at the end blocks; this reads on, and fails when the packed data ends too early
 * there or unpacks to more than the library takes before them.
 */
export async function findUnevenPart(bytes: Uint8Array): Promise<string | null> {
  const mark = Buffer.from(bytes.subarray(0, 4)).toString("hex");
  // Of several parts, one version can read the first alone. Packages come as gzip.
  if (mark === "28b52ffd") return "data packed with zstd";
  const source = Readable.from([bytes]);
  const unpack = mark.startsWith("1f8b") ? createGunzip() : null;
  if (unpack) source.pipe(unpack);
  const parser = new tar.Parser({ strict: true });
  let rest = Buffer.alloc(0);
  let size = 0;
  let type = "0";
  // Blocks of content still to come, and the content when it is about an entry.
  let body = 0;
  let about: Buffer[] = [];
  // The extended header for the next entry, and the long name for it.
  let before: ReturnType<typeof readRecords> = null;
  let longName: string | undefined;
  const cuts = { left: MAX_CUTS };
  // Whether a header before an entry gives it a link name. One version checks that name
  // for a file too, and leaves the file out when it goes outside the folder.
  let link = false;
  // The blocks of zeros at the end, up to two.
  let zeroBlocks = 0;
  let unpacked = 0;
  for await (const chunk of (unpack ?? source) as AsyncIterable<Uint8Array>) {
    unpacked += chunk.length;
    if (unpacked > MAX_RATIO * bytes.length) throw new Error("The archive unpacks to too much");
    if (zeroBlocks === 2) continue;
    const data = Buffer.concat([rest, chunk]);
    let at = 0;
    for (; zeroBlocks < 2 && at + BLOCK <= data.length; at += BLOCK) {
      const block = data.subarray(at, at + BLOCK);
      const inBody = body > 0;
      if (!inBody) {
        const zeros = block.every((byte) => byte === 0);
        // The archive ends with two blocks of zeros. One version stops at the first.
        if (zeros) {
          zeroBlocks++;
          continue;
        }
        if (zeroBlocks > 0) return "an entry behind a block of zeros";
        const uneven = unevenHeader(block);
        if (uneven) return uneven;
        const header = new tar.Header(block);
        type = block.toString("latin1", 156, 157);
        size = header.size ?? 0;
        if (link && FILE_TYPES.includes(type) && !LINK_TYPES.includes(type)) return STRAY_LINK_NAME;
        if (LINK_TYPES.includes(type)) link = false;
        else if (type === "K") link = true;
        // By that size one version also decides whether to read a global header between them.
        if (type === "g" && size > 0 && before?.byLine.size.has(0)) return "an extended header of another one";
        if (!EXTENDED_TYPES.includes(type) && type !== "L" && type !== "K") {
          if (before) {
            const { given, byLine } = before;
            // A name in the prefix alone ends in a slash and is still no folder, so no
            // other value is the same.
            const own = { path: longName ?? (block[0] === 0 ? undefined : header.path), size };
            for (const key of ["path", "size"] as const) {
              // Without a value of the extended header the entry has its own.
              if ([...byLine[key]].some((value) => (value ?? own[key]) !== (given[key] ?? own[key]))) return TWO_READINGS;
            }
            if (FILE_TYPES.includes(type)) size = given.size ?? size;
          }
          before = null;
          longName = undefined;
        }
        about = [];
        body = Math.ceil(size / BLOCK);
      } else {
        body--;
        // The target of a link is left out: no link is unpacked.
        if (EXTENDED_TYPES.includes(type) || type === "L") about.push(Buffer.from(block));
      }
      parser.push(block);
      for (let event = parser.next(); event; event = parser.next()) {
        if (event.type !== "entry") continue;
        const { entry } = event;
        // One version reads a sparse file as a plain one, the other a long name of the old kind.
        if (entry.type === "SparseFile" || type === "N" || (entry.ignore && FILE_TYPES.includes(type))) return "an entry of a type that is not read";
        if (entry.size !== size) return "an entry with two sizes";
      }
      if (inBody && body === 0 && about.length > 0) {
        const text = Buffer.concat(about).subarray(0, size);
        if (EXTENDED_TYPES.includes(type)) {
          const records = readRecords(text, cuts);
          if (!records) return TWO_READINGS;
          if (type !== "g") before = records;
          // In a global header these hold for every entry behind it, not for the next one alone.
          else if (records.link) return STRAY_LINK_NAME;
          else if ([...records.byLine.size].some((value) => value !== undefined)) return TWO_READINGS;
          link ||= records.link;
        } else {
          const name = text.toString("utf8");
          longName = name.split("\0", 1)[0];
          const end = Buffer.byteLength(longName);
          if (!evenName(name) || text.subarray(BLOCK, Math.max(BLOCK, end)).some(inCharacter)) return "a long name with two readings";
        }
      }
    }
    rest = data.subarray(at);
  }
  if (zeroBlocks === 2) return null;
  if (zeroBlocks === 1 && rest.some((byte) => byte !== 0)) return "an entry behind a block of zeros";
  // Zeros end the packed data. One version can go on behind them, by where a chunk starts.
  if (unpack && bytes.subarray(unpack.bytesWritten).some((byte) => byte !== 0)) return "bytes behind the packed data";
  return null;
}
