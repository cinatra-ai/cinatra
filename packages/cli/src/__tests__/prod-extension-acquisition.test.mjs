import { createHash } from "node:crypto";
import path from "node:path";
import os from "node:os";
import { gzipSync } from "node:zlib";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, readdirSync, existsSync, chmodSync } from "node:fs";
import { afterAll, describe, expect, it, vi } from "vitest";
import * as tar from "tar";

// Targeted fs fault injection: everything passes through to the real node:fs
// except renameSync, which throws ONCE when renaming onto the path armed via
// `renameControl.failTo` — used to prove the acquisition swap restores the
// previously verified tree when the final rename into place fails.
const renameControl = vi.hoisted(() => ({ failTo: null }));
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal();
  const renameSync = (from, to) => {
    if (renameControl.failTo !== null && to === renameControl.failTo) {
      renameControl.failTo = null;
      throw new Error("injected rename failure");
    }
    return real.renameSync(from, to);
  };
  return { ...real, renameSync, default: { ...real, renameSync } };
});

import {
  ACQUISITION_MARKER_FILENAME,
  LOCK_FILENAME,
  MAX_DECOMPRESSED_BYTES,
  acquireProdRequiredExtensions,
  classifyEntryPath,
  computeTreeSha256FromDir,
  downloadBounded,
  foldTreeHash,
  gunzipBounded,
  inspectTarball,
  readRequiredExtensionsLock,
} from "../prod-extension-acquisition.mjs";

const tmpDirs = [];
afterAll(() => {
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
});
function scratch(prefix = "acq-test-") {
  const d = mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}

const SHA_A = "a".repeat(40);
const TREE_A = "b".repeat(64);

function lockDoc(overrides = {}) {
  return {
    schemaVersion: 1,
    packages: [
      {
        packageName: "@scope/sample-connector",
        repo: "scope-org/sample-connector",
        resolvedSha: SHA_A,
        packageVersion: "0.1.0",
        treeSha256: TREE_A,
        ...overrides,
      },
    ],
  };
}

function writeLock(dir, doc) {
  const p = path.join(dir, LOCK_FILENAME);
  writeFileSync(p, JSON.stringify(doc, null, 2));
  return p;
}

// --- synthesized archives -----------------------------------------------

/** Build a gzip'd tar buffer from explicit entries via tar.Pack (lets us
 * synthesize entry types codeload would never legitimately produce). */
function packArchive(entries) {
  const pack = new tar.Pack({ gzip: false });
  const chunks = [];
  pack.on("data", (c) => chunks.push(c));
  const done = new Promise((resolve) => pack.on("end", resolve));
  for (const e of entries) {
    const body = e.body ?? "";
    const header = new tar.Header({
      path: e.path,
      mode: e.mode ?? (e.type === "Directory" ? 0o755 : 0o644),
      type: e.type ?? "File",
      size: e.type === "File" || e.type === undefined ? Buffer.byteLength(body) : 0,
      linkpath: e.linkpath,
      mtime: new Date(0),
      uid: 0,
      gid: 0,
    });
    header.encode();
    const entry = new tar.ReadEntry(header);
    pack.add(entry);
    if (header.size > 0) entry.write(Buffer.from(body));
    entry.end();
  }
  pack.end();
  return done.then(() => gzipSync(Buffer.concat(chunks)));
}

/** A well-formed single-root archive like codeload produces. */
function goodArchive({ root = `sample-connector-${SHA_A}`, name = "@scope/sample-connector", version = "0.1.0", extra = [] } = {}) {
  return packArchive([
    { path: `${root}/`, type: "Directory" },
    { path: `${root}/package.json`, body: JSON.stringify({ name, version }) },
    { path: `${root}/index.ts`, body: "export const x = 1;\n" },
    ...extra,
  ]);
}

async function inspect(gzBuffer) {
  const tarBuffer = await gunzipBounded(gzBuffer);
  return inspectTarball(tarBuffer, { tar });
}

// --- lock validation ------------------------------------------------------

describe("readRequiredExtensionsLock", () => {
  it("accepts a well-formed lock", () => {
    const dir = scratch();
    const p = writeLock(dir, lockDoc());
    const lock = readRequiredExtensionsLock(p);
    expect(lock.packages).toHaveLength(1);
  });

  it("throws when the lock is missing", () => {
    expect(() => readRequiredExtensionsLock(path.join(scratch(), LOCK_FILENAME))).toThrow(/lockfile not found/);
  });

  it.each([
    ["packageName", "Not-A-Name", /packageName/],
    ["packageName", "@scope/../escape", /packageName/],
    ["repo", "no-slash", /repo/],
    ["repo", "a/../b", /repo/],
    ["resolvedSha", "main", /resolvedSha/],
    ["resolvedSha", "A".repeat(40), /resolvedSha/],
    ["packageVersion", "latest", /packageVersion/],
    ["treeSha256", "zz", /treeSha256/],
  ])("rejects a bad %s (%s)", (field, value, re) => {
    const dir = scratch();
    const p = writeLock(dir, lockDoc({ [field]: value }));
    expect(() => readRequiredExtensionsLock(p)).toThrow(re);
  });

  it("accepts an entry that names its archive host, and one that names none", () => {
    const dir = scratch();
    const p = writeLock(dir, lockDoc({ archiveHost: "mirror.example.test" }));
    expect(readRequiredExtensionsLock(p).packages[0].archiveHost).toBe("mirror.example.test");
    const dir2 = scratch();
    expect(readRequiredExtensionsLock(writeLock(dir2, lockDoc())).packages[0].archiveHost).toBeUndefined();
  });

  it.each([
    "https://mirror.example.test",
    "mirror.example.test/path",
    "user@mirror.example.test",
    "Mirror.Example.Test",
    "mirror example",
    "",
    "-bad.example.test",
    42,
  ])("rejects a bad archiveHost (%j)", (value) => {
    const dir = scratch();
    expect(() => readRequiredExtensionsLock(writeLock(dir, lockDoc({ archiveHost: value })))).toThrow(/archiveHost/);
  });

  it("rejects duplicates and empty package lists", () => {
    const dir = scratch();
    const doc = lockDoc();
    doc.packages.push({ ...doc.packages[0] });
    expect(() => readRequiredExtensionsLock(writeLock(dir, doc))).toThrow(/duplicate/);
    const dir2 = scratch();
    expect(() => readRequiredExtensionsLock(writeLock(dir2, { schemaVersion: 1, packages: [] }))).toThrow(
      /no "packages"/,
    );
  });
});

// --- path hardening rules ---------------------------------------------------

describe("classifyEntryPath", () => {
  it("strips the single archive root", () => {
    expect(classifyEntryPath("root-abc/package.json")).toEqual({ stripped: "package.json" });
    expect(classifyEntryPath("./root-abc/a/b.ts")).toEqual({ stripped: "a/b.ts" });
    expect(classifyEntryPath("root-abc/")).toEqual({ stripped: "" });
  });
  it("rejects absolute paths, traversal, and drive-letter paths", () => {
    expect(classifyEntryPath("/etc/passwd").violation).toMatch(/absolute/);
    expect(classifyEntryPath("root/../../escape").violation).toMatch(/traversal/);
    expect(classifyEntryPath("C:\\windows\\system32").violation).toMatch(/absolute/);
  });
});

// --- archive inspection -------------------------------------------------

describe("inspectTarball hardening", () => {
  it("accepts a well-formed codeload-shaped archive", async () => {
    const { records, packageJsonRaw, violations } = await inspect(await goodArchive());
    expect(violations).toEqual([]);
    expect(records.map((r) => r.relPath).sort()).toEqual(["index.ts", "package.json"]);
    expect(JSON.parse(packageJsonRaw).name).toBe("@scope/sample-connector");
  });

  it("rejects symlink entries", async () => {
    const gz = await goodArchive({
      extra: [{ path: `sample-connector-${SHA_A}/evil-link`, type: "SymbolicLink", linkpath: "/etc/passwd" }],
    });
    const { violations } = await inspect(gz);
    expect(violations.some((v) => v.includes("forbidden entry type") && v.includes("SymbolicLink"))).toBe(true);
  });

  it("rejects hardlink entries", async () => {
    const gz = await goodArchive({
      extra: [{ path: `sample-connector-${SHA_A}/evil-hard`, type: "Link", linkpath: "package.json" }],
    });
    const { violations } = await inspect(gz);
    expect(violations.some((v) => v.includes("forbidden entry type") && v.includes("Link"))).toBe(true);
  });

  it("rejects FIFO/device entries", async () => {
    const gz = await goodArchive({
      extra: [{ path: `sample-connector-${SHA_A}/evil-fifo`, type: "FIFO" }],
    });
    const { violations } = await inspect(gz);
    expect(violations.some((v) => v.includes("forbidden entry type"))).toBe(true);
  });

  it("rejects path traversal entries", async () => {
    const gz = await goodArchive({
      extra: [{ path: `sample-connector-${SHA_A}/../escape.txt`, body: "boom" }],
    });
    const { violations } = await inspect(gz);
    expect(violations.some((v) => v.includes("traversal"))).toBe(true);
  });

  it("rejects a smuggled acquisition marker", async () => {
    const gz = await goodArchive({
      extra: [{ path: `sample-connector-${SHA_A}/${ACQUISITION_MARKER_FILENAME}`, body: "{}" }],
    });
    const { violations } = await inspect(gz);
    expect(violations.some((v) => v.includes("reserved acquisition-marker"))).toBe(true);
  });

  it("rejects a non-directory entry at the archive root", async () => {
    const gz = await packArchive([{ path: "rogue-root-file", body: "x" }]);
    const { violations } = await inspect(gz);
    expect(violations.some((v) => v.includes("archive root"))).toBe(true);
  });

  it("rejects setuid/setgid/sticky mode bits on files and directories", async () => {
    for (const extra of [
      { path: `sample-connector-${SHA_A}/sneaky`, body: "x", mode: 0o4755 },
      { path: `sample-connector-${SHA_A}/sneaky2`, body: "x", mode: 0o2644 },
      { path: `sample-connector-${SHA_A}/sneaky3`, body: "x", mode: 0o1644 },
      { path: `sample-connector-${SHA_A}/odd-dir/`, type: "Directory", mode: 0o2775 },
    ]) {
      const gz = await goodArchive({ extra: [extra] });
      const { violations } = await inspect(gz);
      expect(
        violations.some((v) => v.includes("special mode bits")),
        `mode ${(extra.mode).toString(8)} must be rejected`,
      ).toBe(true);
    }
  });

  it("accepts umask-noisy modes (codeload emits 664/775) — normalized at extraction", async () => {
    const gz = await goodArchive({
      extra: [
        { path: `sample-connector-${SHA_A}/plain.txt`, body: "x", mode: 0o664 },
        { path: `sample-connector-${SHA_A}/run.sh`, body: "#!/bin/sh\n", mode: 0o775 },
      ],
    });
    const { violations, records } = await inspect(gz);
    expect(violations).toEqual([]);
    const dest = scratch();
    const tarBuffer = await gunzipBounded(gz);
    const { extractVerifiedTarball } = await import("../prod-extension-acquisition.mjs");
    await extractVerifiedTarball(tarBuffer, dest, { tar });
    const { statSync } = await import("node:fs");
    expect(statSync(path.join(dest, "plain.txt")).mode & 0o7777).toBe(0o644);
    expect(statSync(path.join(dest, "run.sh")).mode & 0o7777).toBe(0o755);
    // and the disk re-hash matches the archive hash (modes normalized, not lost)
    expect(computeTreeSha256FromDir(dest)).toBe(foldTreeHash(records));
  });
});

// --- tree hash ------------------------------------------------------------

describe("tree hashing", () => {
  it("foldTreeHash is order-independent and mode-sensitive", () => {
    const a = [
      { relPath: "b.txt", executable: false, sha256: "1".repeat(64) },
      { relPath: "a.txt", executable: false, sha256: "2".repeat(64) },
    ];
    const b = [a[1], a[0]];
    expect(foldTreeHash(a)).toBe(foldTreeHash(b));
    const exec = [{ ...a[0], executable: true }, a[1]];
    expect(foldTreeHash(exec)).not.toBe(foldTreeHash(a));
  });

  it("archive hash equals on-disk hash incl. the exec bit, marker excluded", async () => {
    const gz = await goodArchive({
      extra: [
        {
          path: `sample-connector-${SHA_A}/bin/run.sh`,
          body: "#!/bin/sh\necho hi\n",
          mode: 0o755,
        },
      ],
    });
    const { records } = await inspect(gz);
    const archiveHash = foldTreeHash(records);

    const dir = scratch();
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "@scope/sample-connector", version: "0.1.0" }));
    writeFileSync(path.join(dir, "index.ts"), "export const x = 1;\n");
    mkdirSync(path.join(dir, "bin"));
    writeFileSync(path.join(dir, "bin/run.sh"), "#!/bin/sh\necho hi\n");
    chmodSync(path.join(dir, "bin/run.sh"), 0o755);
    writeFileSync(path.join(dir, ACQUISITION_MARKER_FILENAME), "{}"); // must be excluded
    expect(computeTreeSha256FromDir(dir)).toBe(archiveHash);
  });

  it("re-verify succeeds when pnpm has added a node_modules directory with symlinks inside the acquired tree", async () => {
    // pnpm adds `node_modules/<scope>/<pkg>` as a workspace symlink after
    // `pnpm install`; `computeTreeSha256FromDir` must skip the entire
    // `node_modules/` subtree so the re-verify hash matches the tarball hash
    // (cinatra-cli#74 regression).
    const gz = await goodArchive({
      extra: [{ path: `sample-connector-${SHA_A}/src/index.ts`, body: "export const y = 2;\n" }],
    });
    const { records } = await inspect(gz);
    const archiveHash = foldTreeHash(records);

    const dir = scratch();
    // Reproduce the on-disk layout that the acquisition + pnpm-install creates.
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "@scope/sample-connector", version: "0.1.0" }));
    writeFileSync(path.join(dir, "index.ts"), "export const x = 1;\n");
    mkdirSync(path.join(dir, "src"), { recursive: true });
    writeFileSync(path.join(dir, "src/index.ts"), "export const y = 2;\n");
    writeFileSync(path.join(dir, ACQUISITION_MARKER_FILENAME), "{}");
    // Simulate what pnpm adds: node_modules with a workspace symlink inside.
    const nmScope = path.join(dir, "node_modules", "@cinatra-ai");
    mkdirSync(nmScope, { recursive: true });
    const { symlinkSync } = await import("node:fs");
    symlinkSync("../../../../packages/sdk-extensions", path.join(nmScope, "sdk-extensions"));

    // Before the fix this threw "unexpected non-regular entry … node_modules/…"
    expect(computeTreeSha256FromDir(dir)).toBe(archiveHash);
  });

  it("re-verify succeeds when the node_modules install root itself is a symlink (pnpm hoisted layout)", async () => {
    // cinatra#735: pnpm's nested/hoisted workspace layout can land the
    // `node_modules` install root itself as a SYMLINK (e.g. pointing into
    // `.pnpm`). `dirent.isDirectory()` is false for that, so a name-only skip
    // nested under an isDirectory() branch missed it and failed closed with
    // "unexpected non-regular entry … node_modules/@cinatra-ai/sdk-extensions".
    const gz = await goodArchive({
      extra: [{ path: `sample-connector-${SHA_A}/src/index.ts`, body: "export const y = 2;\n" }],
    });
    const { records } = await inspect(gz);
    const archiveHash = foldTreeHash(records);

    const dir = scratch();
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "@scope/sample-connector", version: "0.1.0" }));
    writeFileSync(path.join(dir, "index.ts"), "export const x = 1;\n");
    mkdirSync(path.join(dir, "src"), { recursive: true });
    writeFileSync(path.join(dir, "src/index.ts"), "export const y = 2;\n");
    writeFileSync(path.join(dir, ACQUISITION_MARKER_FILENAME), "{}");
    // Build the symlink target OUTSIDE the acquired dir (a real node_modules
    // tree elsewhere) and link the package's `node_modules` to it — what
    // pnpm's hoisted layout produces. The skip must short-circuit BEFORE the
    // walk follows the symlink, so the target's contents are never hashed.
    const { symlinkSync } = await import("node:fs");
    const nmTarget = scratch();
    const nmTargetScope = path.join(nmTarget, "@cinatra-ai");
    mkdirSync(nmTargetScope, { recursive: true });
    symlinkSync("../../../../packages/sdk-extensions", path.join(nmTargetScope, "sdk-extensions"));
    // node_modules itself is a symlink -> isDirectory() is false.
    symlinkSync(nmTarget, path.join(dir, "node_modules"));

    expect(computeTreeSha256FromDir(dir)).toBe(archiveHash);
  });

  it("still throws on a symlink outside node_modules in the acquired tree", async () => {
    // The node_modules skip must not widen the guard: a symlink anywhere else
    // in the acquired tree is still a hard error (integrity invariant).
    const { symlinkSync } = await import("node:fs");
    const dir = scratch();
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "@scope/sample-connector", version: "0.1.0" }));
    writeFileSync(path.join(dir, "index.ts"), "export const x = 1;\n");
    // A stray symlink directly in the package root (not under node_modules).
    symlinkSync("/etc/passwd", path.join(dir, "evil-link"));
    expect(() => computeTreeSha256FromDir(dir)).toThrow(/unexpected non-regular entry/);
  });

  it("gunzipBounded rejects output over the bound", async () => {
    const big = gzipSync(Buffer.alloc(4096));
    await expect(gunzipBounded(big, 1024)).rejects.toThrow(/exceeds/);
    expect(MAX_DECOMPRESSED_BYTES).toBeGreaterThan(0);
  });
});

// --- end-to-end acquisition --------------------------------------------------

function fetchFor(gzBuffer, { status = 200 } = {}) {
  return async () => ({
    ok: status === 200,
    status,
    statusText: status === 200 ? "OK" : "Not Found",
    headers: { get: () => null },
    body: (async function* () {
      yield gzBuffer;
    })(),
  });
}

async function workspaceWithLock(gzBuffer, entryOverrides = {}) {
  const root = scratch("acq-ws-");
  writeFileSync(path.join(root, "pnpm-workspace.yaml"), "packages: []\n");
  const tarBuffer = await gunzipBounded(gzBuffer);
  const { records } = await inspectTarball(tarBuffer, { tar });
  writeLock(root, lockDoc({ treeSha256: foldTreeHash(records), ...entryOverrides }));
  return root;
}

describe("acquireProdRequiredExtensions", () => {
  it("skips outside a pnpm workspace (the standalone runtime image)", async () => {
    const root = scratch();
    const result = await acquireProdRequiredExtensions({ repoRoot: root, log: () => {} });
    expect(result).toEqual({ skipped: true, reason: "not-a-workspace" });
  });

  it("skips the standalone runtime root POSITIVELY even when pnpm-workspace.yaml was traced in", async () => {
    // Next's output-file tracing mirrors pnpm-workspace.yaml AND marker-less
    // extension sources into .next/standalone — the runtime image is NOT
    // detectable by "no workspace file". server.js + .next/ at the root is.
    const root = scratch();
    writeFileSync(path.join(root, "pnpm-workspace.yaml"), "packages: []\n");
    writeFileSync(path.join(root, "server.js"), "// next standalone server entry\n");
    mkdirSync(path.join(root, ".next"));
    // A traced, marker-less extension dir — the exact state that made the
    // acquisition refuse ("exists but is not acquisition-managed") and brick
    // `setup prod` in the runtime image before this guard.
    mkdirSync(path.join(root, "extensions/scope/sample-connector"), { recursive: true });
    const result = await acquireProdRequiredExtensions({ repoRoot: root, log: () => {} });
    expect(result).toEqual({ skipped: true, reason: "standalone-runtime-image" });
  });

  it("does NOT skip a real workspace that merely has a .next/ build dir", async () => {
    const gz = await goodArchive();
    const root = await workspaceWithLock(gz);
    mkdirSync(path.join(root, ".next")); // dev/build tree: .next exists, root server.js does not
    const r = await acquireProdRequiredExtensions({ repoRoot: root, fetchImpl: fetchFor(gz), log: () => {} });
    expect(r.skipped).toBeUndefined();
    expect(r.results).toEqual([
      expect.objectContaining({ action: "downloaded", pkgName: "@scope/sample-connector" }),
    ]);
  });

  it("requests the archive from the host the lock entry names", async () => {
    // Only the mirror serves the archive: any other host answers 404, so a
    // request that ignores the lock entry's archiveHost makes the run reject.
    const gz = await goodArchive();
    const root = await workspaceWithLock(gz, { archiveHost: "mirror.example.test:8443" });
    const mirrorUrl = `https://mirror.example.test:8443/scope-org/sample-connector/tar.gz/${SHA_A}`;
    const urls = [];
    const fetchImpl = async (url, ...rest) => {
      urls.push(String(url));
      return fetchFor(gz, { status: String(url) === mirrorUrl ? 200 : 404 })(url, ...rest);
    };
    await expect(
      acquireProdRequiredExtensions({ repoRoot: root, fetchImpl, sleepImpl: async () => {}, log: () => {} }),
    ).resolves.toMatchObject({ results: [{ action: "downloaded" }] });
    expect(urls).toEqual([mirrorUrl]);
  });

  it("requests the archive from the default host when the lock entry names none", async () => {
    const gz = await goodArchive();
    const root = await workspaceWithLock(gz);
    const urls = [];
    await acquireProdRequiredExtensions({
      repoRoot: root,
      fetchImpl: async (url, ...rest) => {
        urls.push(String(url));
        return fetchFor(gz)(url, ...rest);
      },
      log: () => {},
    });
    expect(urls).toEqual([URL_X]);
  });

  it("downloads, verifies, and installs; re-run verifies in place", async () => {
    const gz = await goodArchive();
    const root = await workspaceWithLock(gz);
    const r1 = await acquireProdRequiredExtensions({ repoRoot: root, fetchImpl: fetchFor(gz), log: () => {} });
    expect(r1.results).toEqual([
      expect.objectContaining({ action: "downloaded", changed: true, pkgName: "@scope/sample-connector" }),
    ]);
    const dest = path.join(root, "extensions/scope/sample-connector");
    expect(existsSync(path.join(dest, "package.json"))).toBe(true);
    expect(existsSync(path.join(dest, ACQUISITION_MARKER_FILENAME))).toBe(true);

    let fetched = 0;
    const r2 = await acquireProdRequiredExtensions({
      repoRoot: root,
      fetchImpl: async (...args) => {
        fetched += 1;
        return fetchFor(gz)(...args);
      },
      log: () => {},
    });
    expect(fetched).toBe(0);
    expect(r2.results[0].action).toBe("verified-existing");
  });

  it("fails loud on HTTP failure", async () => {
    const gz = await goodArchive();
    const root = await workspaceWithLock(gz);
    await expect(
      acquireProdRequiredExtensions({ repoRoot: root, fetchImpl: fetchFor(gz, { status: 404 }), log: () => {} }),
    ).rejects.toThrow(/HTTP 404/);
  });

  it("fails loud on tree-hash mismatch and leaves nothing on disk", async () => {
    const gz = await goodArchive();
    const root = await workspaceWithLock(gz);
    const tampered = await goodArchive({ extra: [{ path: `sample-connector-${SHA_A}/extra.txt`, body: "x" }] });
    await expect(
      acquireProdRequiredExtensions({ repoRoot: root, fetchImpl: fetchFor(tampered), log: () => {} }),
    ).rejects.toThrow(/tree hash mismatch/);
    expect(existsSync(path.join(root, "extensions/scope/sample-connector"))).toBe(false);
  });

  it("fails loud on package name/version mismatch", async () => {
    const gz = await goodArchive();
    const root = await workspaceWithLock(gz);
    const wrongVersion = await goodArchive({ version: "9.9.9" });
    const tarBuffer = await gunzipBounded(wrongVersion);
    const { records } = await inspectTarball(tarBuffer, { tar });
    writeLock(root, lockDoc({ treeSha256: foldTreeHash(records) })); // hash matches, manifest does not
    await expect(
      acquireProdRequiredExtensions({ repoRoot: root, fetchImpl: fetchFor(wrongVersion), log: () => {} }),
    ).rejects.toThrow(/version "9\.9\.9" does not match/);
    expect(gz.length).toBeGreaterThan(0);
  });

  it("fails loud on an unsafe archive", async () => {
    const evil = await goodArchive({
      extra: [{ path: `sample-connector-${SHA_A}/evil`, type: "SymbolicLink", linkpath: "/etc" }],
    });
    const root = await workspaceWithLock(await goodArchive());
    await expect(
      acquireProdRequiredExtensions({ repoRoot: root, fetchImpl: fetchFor(evil), log: () => {} }),
    ).rejects.toThrow(/unsafe archive/);
  });

  it("refuses to clobber an unmanaged directory (a dev checkout)", async () => {
    const gz = await goodArchive();
    const root = await workspaceWithLock(gz);
    const dest = path.join(root, "extensions/scope/sample-connector");
    mkdirSync(dest, { recursive: true });
    writeFileSync(path.join(dest, "package.json"), "{}");
    await expect(
      acquireProdRequiredExtensions({ repoRoot: root, fetchImpl: fetchFor(gz), log: () => {} }),
    ).rejects.toThrow(/not acquisition-managed/);
  });

  it("re-acquires when the lock pin moved past the marker", async () => {
    const gz = await goodArchive();
    const root = await workspaceWithLock(gz);
    await acquireProdRequiredExtensions({ repoRoot: root, fetchImpl: fetchFor(gz), log: () => {} });

    // Move the pin: same content tree but a different resolvedSha in the lock.
    const lock = JSON.parse(readFileSync(path.join(root, LOCK_FILENAME), "utf8"));
    lock.packages[0].resolvedSha = "c".repeat(40);
    writeFileSync(path.join(root, LOCK_FILENAME), JSON.stringify(lock));
    const r = await acquireProdRequiredExtensions({ repoRoot: root, fetchImpl: fetchFor(gz), log: () => {} });
    expect(r.results[0].action).toBe("downloaded");
    const marker = JSON.parse(
      readFileSync(path.join(root, "extensions/scope/sample-connector", ACQUISITION_MARKER_FILENAME), "utf8"),
    );
    expect(marker.resolvedSha).toBe("c".repeat(40));
  });

  it("keeps the previously verified tree when a pin-moved re-acquisition fails", async () => {
    const gz = await goodArchive();
    const root = await workspaceWithLock(gz);
    await acquireProdRequiredExtensions({ repoRoot: root, fetchImpl: fetchFor(gz), log: () => {} });

    // Move the pin, then make the replacement download fail.
    const lock = JSON.parse(readFileSync(path.join(root, LOCK_FILENAME), "utf8"));
    lock.packages[0].resolvedSha = "c".repeat(40);
    writeFileSync(path.join(root, LOCK_FILENAME), JSON.stringify(lock));
    await expect(
      acquireProdRequiredExtensions({ repoRoot: root, fetchImpl: fetchFor(gz, { status: 404 }), log: () => {} }),
    ).rejects.toThrow(/HTTP 404/);
    // The old verified tree must still be in place (no empty slot).
    expect(existsSync(path.join(root, "extensions/scope/sample-connector/package.json"))).toBe(true);
  });

  it("restores the old verified tree when the final rename into place fails (slot never left empty)", async () => {
    const gz = await goodArchive();
    const root = await workspaceWithLock(gz);
    await acquireProdRequiredExtensions({ repoRoot: root, fetchImpl: fetchFor(gz), log: () => {} });

    // Move the pin so a real re-acquisition runs, then fail the final swap
    // (the rename of the fully verified replacement onto the slot).
    const lock = JSON.parse(readFileSync(path.join(root, LOCK_FILENAME), "utf8"));
    lock.packages[0].resolvedSha = "c".repeat(40);
    writeFileSync(path.join(root, LOCK_FILENAME), JSON.stringify(lock));
    const dest = path.join(root, "extensions/scope/sample-connector");
    renameControl.failTo = dest;
    await expect(
      acquireProdRequiredExtensions({ repoRoot: root, fetchImpl: fetchFor(gz), log: () => {} }),
    ).rejects.toThrow(/injected rename failure/);

    // The old verified tree is restored — original content AND marker — and
    // no .acquire-* working dirs are left behind.
    expect(existsSync(path.join(dest, "package.json"))).toBe(true);
    const marker = JSON.parse(readFileSync(path.join(dest, ACQUISITION_MARKER_FILENAME), "utf8"));
    expect(marker.resolvedSha).toBe(SHA_A);
    const debris = readdirSync(path.join(root, "extensions")).filter((n) => n.startsWith(".acquire-"));
    expect(debris).toEqual([]);
  });

  it("fails loud when the lock and the declared extensions drift apart", async () => {
    const gz = await goodArchive();
    const root = await workspaceWithLock(gz);
    writeFileSync(
      path.join(root, "package.json"),
      JSON.stringify({
        cinatra: { extensions: ["@scope/sample-connector@^0.1.0", "@scope/undeclared-in-lock@^0.1.0"] },
      }),
    );
    await expect(
      acquireProdRequiredExtensions({ repoRoot: root, fetchImpl: fetchFor(gz), log: () => {} }),
    ).rejects.toThrow(/declared but not locked: @scope\/undeclared-in-lock/);
  });

  it("fails loud when a present manifest declares no required extensions at all", async () => {
    // Fail-closed bijection: only a root with NO package.json skips the
    // cross-check; a manifest without the block while the lock pins packages
    // is itself drift.
    const gz = await goodArchive();
    const root = await workspaceWithLock(gz);
    writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "scratch" }));
    await expect(
      acquireProdRequiredExtensions({ repoRoot: root, fetchImpl: fetchFor(gz), log: () => {} }),
    ).rejects.toThrow(/locked but not declared: @scope\/sample-connector/);
  });

  it("applies canonical modes regardless of the process umask", async () => {
    const previousUmask = process.umask(0o077);
    try {
      const gz = await goodArchive({
        extra: [{ path: `sample-connector-${SHA_A}/bin/run.sh`, body: "#!/bin/sh\n", mode: 0o775 }],
      });
      const root = await workspaceWithLock(gz);
      await acquireProdRequiredExtensions({ repoRoot: root, fetchImpl: fetchFor(gz), log: () => {} });
      const { statSync } = await import("node:fs");
      const dest = path.join(root, "extensions/scope/sample-connector");
      expect(statSync(path.join(dest, "package.json")).mode & 0o7777).toBe(0o644);
      expect(statSync(path.join(dest, "bin/run.sh")).mode & 0o7777).toBe(0o755);
      expect(statSync(path.join(dest, "bin")).mode & 0o7777).toBe(0o755);
    } finally {
      process.umask(previousUmask);
    }
  });

  it("fails loud when marker-claimed content was tampered with", async () => {
    const gz = await goodArchive();
    const root = await workspaceWithLock(gz);
    await acquireProdRequiredExtensions({ repoRoot: root, fetchImpl: fetchFor(gz), log: () => {} });
    writeFileSync(path.join(root, "extensions/scope/sample-connector/index.ts"), "tampered\n");
    await expect(
      acquireProdRequiredExtensions({ repoRoot: root, fetchImpl: fetchFor(gz), log: () => {} }),
    ).rejects.toThrow(/does not match the locked treeSha256/);
  });
});

// --- download tries (cinatra#5210) ---------------------------------------------

const GOOD_BODY = Buffer.from("archive-bytes");

function answer(status, { headers = {}, body = [GOOD_BODY], statusText } = {}) {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: statusText ?? (status === 200 ? "OK" : `status ${status}`),
    headers: { get: (k) => lower[k.toLowerCase()] ?? null },
    body: (async function* () {
      for (const part of body) {
        if (part instanceof Error) throw part;
        yield part;
      }
    })(),
  };
}

/** A fake fetch that plays `steps` in order (a step is an answer or an Error to reject with);
 * the last step repeats. An answer is built fresh per call (its body stream is single-use). */
function scriptedFetch(steps) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    const step = steps[Math.min(calls.length - 1, steps.length - 1)];
    if (step instanceof Error) throw step;
    return typeof step === "function" ? step() : step;
  };
  fn.calls = calls;
  return fn;
}

function fakeSleep() {
  const pauses = [];
  const fn = async (ms) => {
    pauses.push(ms);
  };
  fn.pauses = pauses;
  return fn;
}

const URL_X = "https://codeload.github.com/scope-org/sample-connector/tar.gz/" + SHA_A;

/** Steps are given as thunks (`() => answer(...)`) or Errors so every try gets a fresh body. */
function tryDownload(steps, extra = {}) {
  const fetchImpl = scriptedFetch(steps);
  const sleepImpl = fakeSleep();
  const lines = [];
  const promise = downloadBounded(URL_X, {
    fetchImpl,
    sleepImpl,
    randomImpl: () => 0,
    log: (l) => lines.push(l),
    ...extra,
  });
  return { fetchImpl, sleepImpl, lines, promise };
}

describe("downloadBounded tries again", () => {
  // red-first-pin: a successful first try makes one call and no pause
  it("a successful first try makes one call and no pause", async () => {
    const t = tryDownload([() => answer(200)]);
    await expect(t.promise).resolves.toEqual(GOOD_BODY);
    expect(t.fetchImpl.calls).toHaveLength(1);
    expect(t.sleepImpl.pauses).toEqual([]);
    expect(t.lines).toEqual([]);
  });

  it("tries again after a 429 and succeeds, with one pause", async () => {
    const t = tryDownload([() => answer(429, { statusText: "Too Many Requests" }), () => answer(200)]);
    await expect(t.promise).resolves.toEqual(GOOD_BODY);
    expect(t.fetchImpl.calls).toHaveLength(2);
    expect(t.sleepImpl.pauses).toEqual([2000]);
  });

  it("tries again after a 503", async () => {
    const t = tryDownload([() => answer(503), () => answer(200)]);
    await expect(t.promise).resolves.toEqual(GOOD_BODY);
    expect(t.fetchImpl.calls).toHaveLength(2);
    expect(t.sleepImpl.pauses).toHaveLength(1);
  });

  it("tries again after a rejected fetch", async () => {
    const t = tryDownload([new Error("socket hang up"), () => answer(200)]);
    await expect(t.promise).resolves.toEqual(GOOD_BODY);
    expect(t.fetchImpl.calls).toHaveLength(2);
    expect(t.sleepImpl.pauses).toHaveLength(1);
  });

  it("tries again after a body stream that breaks, without keeping the partial bytes", async () => {
    const t = tryDownload([
      () => answer(200, { body: [Buffer.from("partial"), new Error("read ECONNRESET")] }),
      () => answer(200),
    ]);
    await expect(t.promise).resolves.toEqual(GOOD_BODY);
    expect(t.fetchImpl.calls).toHaveLength(2);
    expect(t.sleepImpl.pauses).toHaveLength(1);
  });

  it("pauses grow 2 s, 4 s, 8 s, 16 s (spread added on top)", async () => {
    const t = tryDownload([() => answer(500), () => answer(500), () => answer(500), () => answer(500), () => answer(200)], {
      randomImpl: () => 0.5,
    });
    await expect(t.promise).resolves.toEqual(GOOD_BODY);
    expect(t.sleepImpl.pauses).toEqual([2250, 4500, 9000, 18000]);
  });

  it("sends the same URL and options on each try and no credentials", async () => {
    const t = tryDownload([() => answer(429), () => answer(200)]);
    await t.promise;
    const [a, b] = t.fetchImpl.calls;
    expect(b.url).toBe(a.url);
    expect(Object.keys(b.init).sort()).toEqual(["redirect", "signal"]);
    expect(b.init.redirect).toBe("follow");
  });

  it("honours Retry-After in seconds", async () => {
    const t = tryDownload([() => answer(429, { headers: { "Retry-After": "7" } }), () => answer(200)]);
    await t.promise;
    expect(t.sleepImpl.pauses).toEqual([7000]);
  });

  it("caps a large Retry-After at 60 s", async () => {
    const t = tryDownload([() => answer(429, { headers: { "Retry-After": "3600" } }), () => answer(200)]);
    await t.promise;
    expect(t.sleepImpl.pauses).toEqual([60000]);
  });

  it("honours Retry-After as an HTTP date", async () => {
    const now = Date.parse("2026-11-30T17:53:00Z");
    const t = tryDownload(
      [() => answer(503, { headers: { "Retry-After": "Mon, 30 Nov 2026 17:53:09 GMT" } }), () => answer(200)],
      { nowImpl: () => now },
    );
    await t.promise;
    expect(t.sleepImpl.pauses).toEqual([9000]);
  });

  it("ignores a Retry-After it cannot read and uses the growing pause", async () => {
    const t = tryDownload([() => answer(429, { headers: { "Retry-After": "soon" } }), () => answer(200)]);
    await t.promise;
    expect(t.sleepImpl.pauses).toEqual([2000]);
  });

  it("fails after five 429s with the last status and exactly four pauses", async () => {
    const t = tryDownload([() => answer(429, { statusText: "Too Many Requests" })]);
    await expect(t.promise).rejects.toThrow(
      `[prod-extension-acquisition] fetch ${URL_X} failed: HTTP 429 Too Many Requests (gave up after 5 tries)`,
    );
    expect(t.fetchImpl.calls).toHaveLength(5);
    expect(t.sleepImpl.pauses).toHaveLength(4);
  });

  it("fails after five rejected fetches naming the last error", async () => {
    const t = tryDownload([new Error("getaddrinfo EAI_AGAIN")]);
    await expect(t.promise).rejects.toThrow(/fetch .* failed: getaddrinfo EAI_AGAIN \(gave up after 5 tries\)/);
    expect(t.sleepImpl.pauses).toHaveLength(4);
  });

  it("stops when the shared pause budget is used up", async () => {
    const budget = { remainingMs: 70_000 };
    const t = tryDownload([() => answer(429, { headers: { "Retry-After": "60" } })], { retryBudget: budget });
    await expect(t.promise).rejects.toThrow(/HTTP 429/);
    expect(t.sleepImpl.pauses).toEqual([60000, 10000]);
    expect(t.fetchImpl.calls).toHaveLength(3);
  });

  // red-first-pin: does not try again after a 404
  // red-first-pin: does not try again after a 401
  // red-first-pin: does not try again after a 403
  // red-first-pin: does not try again after a 400
  // red-first-pin: does not try again after a 410
  it.each([
    [404, "Not Found"],
    [401, "Unauthorized"],
    [403, "Forbidden"],
    [400, "Bad Request"],
    [410, "Gone"],
  ])("does not try again after a %i", async (status, statusText) => {
    const t = tryDownload([() => answer(status, { statusText }), () => answer(200)]);
    await expect(t.promise).rejects.toThrow(`fetch ${URL_X} failed: HTTP ${status} ${statusText}`);
    expect(t.fetchImpl.calls).toHaveLength(1);
    expect(t.sleepImpl.pauses).toEqual([]);
  });

  // red-first-pin: does not try again after a timeout
  it("does not try again after a timeout",async () => {
    const timeout = Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
    const t = tryDownload([timeout, () => answer(200)]);
    await expect(t.promise).rejects.toThrow(/failed: The operation was aborted due to timeout/);
    expect(t.fetchImpl.calls).toHaveLength(1);
    expect(t.sleepImpl.pauses).toEqual([]);
  });

  // red-first-pin: does not try again when the size bound is exceeded
  it("does not try again when the size bound is exceeded",async () => {
    const t = tryDownload([() => answer(200, { body: [Buffer.alloc(50)] }), () => answer(200)], { maxBytes: 10 });
    await expect(t.promise).rejects.toThrow(/download exceeds the 10-byte bound/);
    expect(t.fetchImpl.calls).toHaveLength(1);
    expect(t.sleepImpl.pauses).toEqual([]);
  });

  // red-first-pin: does not try again when the declared size is over the bound
  it("does not try again when the declared size is over the bound",async () => {
    const t = tryDownload([() => answer(200, { headers: { "Content-Length": "50" } }), () => answer(200)], {
      maxBytes: 10,
    });
    await expect(t.promise).rejects.toThrow(/declared size 50 exceeds/);
    expect(t.fetchImpl.calls).toHaveLength(1);
    expect(t.sleepImpl.pauses).toEqual([]);
  });

  it("prints one line per retry naming the package, the try, the status and the pause", async () => {
    const t = tryDownload(
      [
        () => answer(429, { statusText: "Too Many Requests" }),
        () => answer(503, { statusText: "Service Unavailable" }),
        () => answer(200),
      ],
      { label: "@scope/sample-connector@0.1.0" },
    );
    await t.promise;
    expect(t.lines).toEqual([
      "  - @scope/sample-connector@0.1.0: HTTP 429 Too Many Requests; try 2 of 5 after a pause of 2 s…",
      "  - @scope/sample-connector@0.1.0: HTTP 503 Service Unavailable; try 3 of 5 after a pause of 4 s…",
    ]);
  });
});

describe("acquireProdRequiredExtensions download tries", () => {
  it("tries a 429 again and installs, naming the package in the retry line", async () => {
    const gz = await goodArchive();
    const root = await workspaceWithLock(gz);
    const sleepImpl = fakeSleep();
    const lines = [];
    let n = 0;
    const r = await acquireProdRequiredExtensions({
      repoRoot: root,
      fetchImpl: async (...args) => {
        n += 1;
        return n === 1 ? answer(429, { statusText: "Too Many Requests" }) : fetchFor(gz)(...args);
      },
      sleepImpl,
      log: (l) => lines.push(l),
    });
    expect(r.results[0].action).toBe("downloaded");
    expect(n).toBe(2);
    expect(sleepImpl.pauses).toHaveLength(1);
    expect(lines.some((l) => l.includes("@scope/sample-connector@0.1.0") && l.includes("HTTP 429"))).toBe(true);
  });

  // red-first-pin: does not try again after a checksum mismatch
  it("does not try again after a checksum mismatch",async () => {
    const gz = await goodArchive();
    const root = await workspaceWithLock(gz);
    const tampered = await goodArchive({ extra: [{ path: `sample-connector-${SHA_A}/extra.txt`, body: "x" }] });
    const sleepImpl = fakeSleep();
    let n = 0;
    await expect(
      acquireProdRequiredExtensions({
        repoRoot: root,
        fetchImpl: async (...args) => {
          n += 1;
          return fetchFor(tampered)(...args);
        },
        sleepImpl,
        log: () => {},
      }),
    ).rejects.toThrow(/tree hash mismatch/);
    expect(n).toBe(1);
    expect(sleepImpl.pauses).toEqual([]);
  });

  // red-first-pin: does not try again when the archive does not unpack
  it("does not try again when the archive does not unpack",async () => {
    const gz = await goodArchive();
    const root = await workspaceWithLock(gz);
    const sleepImpl = fakeSleep();
    let n = 0;
    await expect(
      acquireProdRequiredExtensions({
        repoRoot: root,
        fetchImpl: async (...args) => {
          n += 1;
          return fetchFor(Buffer.from("not a gzip archive"))(...args);
        },
        sleepImpl,
        log: () => {},
      }),
    ).rejects.toThrow(/gunzip failed/);
    expect(n).toBe(1);
    expect(sleepImpl.pauses).toEqual([]);
  });
});

// --- pinned skill folder (cinatra#5320) ---------------------------------------

describe("a skillFolder lock entry", () => {
  const ROOT = `example-skills-${SHA_A}`;
  const FOLDER = "skills/sample-guide";
  const SKILL_BODY = "---\nname: sample-guide\n---\nGuide body.\n";
  const NOTE_BODY = "a note\n";
  const sha256 = (s) => createHash("sha256").update(s).digest("hex");
  // The digest of exactly the folder's files, computed here by hand.
  const FOLDER_TREE = foldTreeHash([
    { relPath: "SKILL.md", executable: false, sha256: sha256(SKILL_BODY) },
    { relPath: "notes/a.md", executable: false, sha256: sha256(NOTE_BODY) },
  ]);
  const folderEntry = (over = {}) => ({
    packageName: "@example-org/sample-guide-skill",
    repo: "example-org/example-skills",
    resolvedSha: SHA_A,
    packageVersion: "1.0.0",
    skillFolder: FOLDER,
    treeSha256: FOLDER_TREE,
    ...over,
  });
  // A third-party repository: no manifest of ours, other folders beside the
  // pinned one (one holding a symlink, which is outside the folder and ignored).
  const repoArchive = (extra = [], { folder = true } = {}) =>
    packArchive([
      { path: `${ROOT}/`, type: "Directory" },
      { path: `${ROOT}/package.json`, body: JSON.stringify({ name: "example-skills", private: true }) },
      { path: `${ROOT}/README.md`, body: "# skills\n" },
      { path: `${ROOT}/skills/`, type: "Directory" },
      { path: `${ROOT}/skills/other/`, type: "Directory" },
      { path: `${ROOT}/skills/other/SKILL.md`, body: "other\n" },
      { path: `${ROOT}/skills/other/link`, type: "SymbolicLink", linkpath: "../../README.md" },
      ...(folder
        ? [
            { path: `${ROOT}/${FOLDER}/`, type: "Directory" },
            { path: `${ROOT}/${FOLDER}/SKILL.md`, body: SKILL_BODY },
            { path: `${ROOT}/${FOLDER}/notes/`, type: "Directory" },
            { path: `${ROOT}/${FOLDER}/notes/a.md`, body: NOTE_BODY },
          ]
        : []),
      ...extra,
    ]);
  function folderWorkspace(entry = folderEntry()) {
    const root = scratch("acq-folder-");
    writeFileSync(path.join(root, "pnpm-workspace.yaml"), "packages: []\n");
    writeLock(root, { schemaVersion: 1, packages: [entry] });
    return root;
  }
  const acquire = (root, gz) => acquireProdRequiredExtensions({ repoRoot: root, fetchImpl: fetchFor(gz), log: () => {} });
  const dest = (root) => path.join(root, "extensions/example-org/sample-guide-skill");

  it("acquires only the folder into skills/<slug>/ with a manifest derived from the lock entry; a re-run verifies in place", async () => {
    // red-first-expect: promise rejected "Error: [prod-extension-acquisition]
    const gz = await repoArchive();
    const root = folderWorkspace();
    await expect(acquire(root, gz)).resolves.toMatchObject({
      results: [{ pkgName: "@example-org/sample-guide-skill", action: "downloaded", changed: true }],
    });
    const d = dest(root);
    expect(readdirSync(d).sort()).toEqual([ACQUISITION_MARKER_FILENAME, "package.json", "skills"]);
    expect(readdirSync(path.join(d, "skills"))).toEqual(["sample-guide"]);
    expect(readFileSync(path.join(d, "skills/sample-guide/SKILL.md"), "utf8")).toBe(SKILL_BODY);
    expect(readFileSync(path.join(d, "skills/sample-guide/notes/a.md"), "utf8")).toBe(NOTE_BODY);
    expect(JSON.parse(readFileSync(path.join(d, "package.json"), "utf8"))).toEqual({
      name: "@example-org/sample-guide-skill",
      version: "1.0.0",
      cinatra: { apiVersion: "cinatra.ai/v1", kind: "skill", dependencies: [] },
    });
    await expect(acquire(root, gz)).resolves.toMatchObject({ results: [{ action: "verified-existing", changed: false }] });
  });

  it.each([
    ["a `..` segment", "skills/../outside"],
    ["an absolute path", "/etc/sample"],
    ["a leading-dot segment", ".github/sample"],
    ["an empty string", ""],
  ])("the lock reader refuses a skillFolder with %s", (_label, skillFolder) => {
    const p = writeLock(scratch(), { schemaVersion: 1, packages: [folderEntry({ skillFolder })] });
    expect(() => readRequiredExtensionsLock(p)).toThrow(/skillFolder must/);
  });

  it("refuses a folder that is missing from the repository", async () => {
    const root = folderWorkspace();
    await expect(acquire(root, await repoArchive([], { folder: false }))).rejects.toThrow(
      /skill folder "skills\/sample-guide" is missing/,
    );
    expect(existsSync(dest(root))).toBe(false);
  });

  it("refuses a folder without SKILL.md", async () => {
    const root = folderWorkspace();
    const gz = await packArchive([
      { path: `${ROOT}/`, type: "Directory" },
      { path: `${ROOT}/${FOLDER}/notes/a.md`, body: NOTE_BODY },
    ]);
    await expect(acquire(root, gz)).rejects.toThrow(/carries no SKILL\.md/);
    expect(existsSync(dest(root))).toBe(false);
  });

  it("refuses when the folder path itself is a symlink out of the repository", async () => {
    const root = folderWorkspace();
    const gz = await packArchive([
      { path: `${ROOT}/`, type: "Directory" },
      { path: `${ROOT}/skills/`, type: "Directory" },
      { path: `${ROOT}/${FOLDER}`, type: "SymbolicLink", linkpath: "/etc" },
    ]);
    await expect(acquire(root, gz)).rejects.toThrow(/skill folder path must be plain directories/);
    expect(existsSync(dest(root))).toBe(false);
  });

  it("refuses a symlink inside the folder", async () => {
    const root = folderWorkspace();
    const gz = await repoArchive([{ path: `${ROOT}/${FOLDER}/escape`, type: "SymbolicLink", linkpath: "../../../.." }]);
    await expect(acquire(root, gz)).rejects.toThrow(
      /:skills\/sample-guide\): unsafe archive[^]*sample-guide\/escape: forbidden entry type "SymbolicLink"/,
    );
    expect(existsSync(dest(root))).toBe(false);
  });

  it("refuses a digest mismatch of the folder", async () => {
    const root = folderWorkspace();
    const gz = await repoArchive([{ path: `${ROOT}/${FOLDER}/smuggled.md`, body: "extra\n" }]);
    await expect(acquire(root, gz)).rejects.toThrow(/\(example-org\/example-skills#aaaaaaaaaaaa:skills\/sample-guide\): tree hash mismatch/);
    expect(existsSync(dest(root))).toBe(false);
  });

  it("refuses a repository that carries a package manifest of ours", async () => {
    const root = folderWorkspace();
    const gz = await packArchive([
      { path: `${ROOT}/`, type: "Directory" },
      { path: `${ROOT}/package.json`, body: JSON.stringify({ name: "@example-org/x", cinatra: { kind: "connector" } }) },
      { path: `${ROOT}/${FOLDER}/SKILL.md`, body: SKILL_BODY },
      { path: `${ROOT}/${FOLDER}/notes/a.md`, body: NOTE_BODY },
    ]);
    await expect(acquire(root, gz)).rejects.toThrow(/carries a package manifest of ours/);
  });

  it("refuses an acquired slot that holds more than the pinned folder", async () => {
    // red-first-expect: promise rejected "Error: [prod-extension-acquisition]
    const gz = await repoArchive();
    const root = folderWorkspace();
    await expect(acquire(root, gz)).resolves.toBeTruthy();
    writeFileSync(path.join(dest(root), "index.js"), "export default 1;\n");
    await expect(acquire(root, gz)).rejects.toThrow(/holds more than the pinned skill folder/);
  });
});
