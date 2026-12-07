import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync, symlinkSync, readdirSync, lstatSync } from "node:fs";
import { describe, expect, it, afterAll } from "vitest";
import * as tar from "tar";

import { computeTreeSha256FromDir } from "../prod-extension-acquisition.mjs";

import {
  destDirForExtension,
  parseDevExtensionFlags,
  selectEntries,
  extensionEnvOverrideVarFor,
  loadDevExtensionPins,
  readDevExtensionsConfig,
  syncCinatraDevExtensions,
  REQUIRED_EXTENSIONS_LOCK_FILENAME,
} from "../cinatra-dev-extensions.mjs";
// A namespace read for the cinatra#4484 prune: on a module without it, only
// its own cases fail, not the whole file.
import * as devExtensions from "../cinatra-dev-extensions.mjs";

const pruneToDeclaredCheckouts = (args) => devExtensions.pruneToDeclaredCheckouts(args);

// cinatra#5466: the kind is the one the config entry, the lock entry or the
// checkout's manifest declares, never the ending of the package name.
describe("the kind of a dev extension comes from its declaration or its manifest", () => {
  const gitOk = () => "";
  const manifestDeps = (config, manifests) => ({
    readFile: (p) => {
      for (const [dir, manifest] of Object.entries(manifests)) {
        if (p === path.join(path.resolve("/repo/extensions", dir), "package.json")) return JSON.stringify(manifest);
      }
      if (p.endsWith(".lock.json")) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      if (p === path.join("/repo", "package.json")) return JSON.stringify({ cinatra: { devExtensions: config } });
      throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
    },
    exists: () => false,
    readdir: () => [],
    mkdirp: () => {},
    git: gitOk,
  });
  const sync = (config, manifests, argv = []) =>
    syncCinatraDevExtensions({ repoRoot: "/repo", targetRoot: "/repo", argv, env: {}, log: () => {}, deps: manifestDeps(config, manifests) });

  it("a package named without any kind ending gets its kind from its manifest", async () => {
    const r = await sync({ "@example-org/reporter": { url: "/x/reporter.git" } }, { "example-org/reporter": { cinatra: { kind: "agent" } } });
    expect(r.results.map((x) => `${x.pkgName} ${x.kind}`)).toEqual(["@example-org/reporter agent"]);
  });

  it("a package whose name ends in -connector but whose manifest says agent is an agent", async () => {
    const r = await sync(
      { "@example-org/reporter-connector": { url: "/x/reporter-connector.git" } },
      { "example-org/reporter-connector": { cinatra: { kind: "agent" } } },
    );
    expect(r.results.map((x) => `${x.pkgName} ${x.kind}`)).toEqual(["@example-org/reporter-connector agent"]);
  });

  it("a manifest without a kind fails with the package and the manifest named", async () => {
    await expect(
      sync({ "@example-org/reporter": { url: "/x/reporter.git" } }, { "example-org/reporter": { name: "@example-org/reporter" } }),
    ).rejects.toThrow(/"@example-org\/reporter": the cinatra\.kind of .*package\.json declares no kind; expected one of agent, connector, artifact, skill, workflow\. The kind is never read from the package name\./);
  });

  it("a manifest with an unknown kind fails with the kind named", async () => {
    await expect(
      sync({ "@example-org/reporter": { url: "/x/reporter.git" } }, { "example-org/reporter": { cinatra: { kind: "agents" } } }),
    ).rejects.toThrow(/declares the unknown kind "agents"/);
  });

  it("--kind reads the manifest of an existing checkout, never the name ending", () => {
    const config = {
      "@example-org/reporter": { url: "u1" },
      "@example-org/reporter-connector": { url: "u2" },
    };
    const { readFile } = manifestDeps(config, {
      "example-org/reporter": { cinatra: { kind: "agent" } },
      "example-org/reporter-connector": { cinatra: { kind: "agent" } },
    });
    const sel = selectEntries(config, parseDevExtensionFlags(["--kind", "agent"]), { targetRoot: "/repo", readFile });
    expect(sel.map((e) => e.pkgName)).toEqual(["@example-org/reporter", "@example-org/reporter-connector"]);
  });

  it("--kind on an entry that declares no kind and has no checkout fails with the package named", () => {
    const config = { "@example-org/reporter": { url: "u1" } };
    const { readFile } = manifestDeps(config, {});
    expect(() => selectEntries(config, parseDevExtensionFlags(["--kind", "agent"]), { targetRoot: "/repo", readFile })).toThrow(
      /"@example-org\/reporter": its kind is read from .*package\.json, which has no checkout with a package\.json there yet/,
    );
  });

  it("a kind the lock entry declares is used before any checkout exists", () => {
    const config = { "@example-org/reporter": { url: "u1" } };
    const pins = new Map([["@example-org/reporter", { source: "cinatra-dev-extensions.lock.json", kind: "artifact" }]]);
    const sel = selectEntries(config, parseDevExtensionFlags(["--kind", "artifact"]), { targetRoot: "/repo", pins, readFile: () => {
      throw new Error("no manifest read is needed");
    } });
    expect(sel.map((e) => `${e.pkgName} ${e.kind}`)).toEqual(["@example-org/reporter artifact"]);
  });
});

describe("destDirForExtension", () => {
  it("maps @scope/name → <root>/extensions/<scope>/<name>", () => {
    expect(destDirForExtension("@cinatra-ai/resend-connector", {}, "/repo")).toBe(
      path.resolve("/repo/extensions/cinatra-ai/resend-connector"),
    );
    expect(destDirForExtension("@example-vendor/blog-connector", {}, "/repo")).toBe(
      path.resolve("/repo/extensions/example-vendor/blog-connector"),
    );
  });
  it("honors an explicit spec.path", () => {
    expect(destDirForExtension("@x/y", { path: "custom/loc" }, "/repo")).toBe(
      path.resolve("/repo/custom/loc"),
    );
  });

  // Path-traversal containment (security): a malicious config key / spec.path
  // must never resolve outside the repo (spec.path) or extensions/ (derived).
  it("throws on a path-traversal package key", () => {
    expect(() => destDirForExtension("@cinatra-ai/../../outside", {}, "/repo")).toThrow(/invalid extension package name/);
  });
  it("throws on a name segment containing a slash", () => {
    expect(() => destDirForExtension("@cinatra-ai/a/b", {}, "/repo")).toThrow(/invalid extension package name/);
  });
  it("throws on an absolute spec.path that escapes the repo", () => {
    expect(() => destDirForExtension("@x/y", { path: "/etc/passwd" }, "/repo")).toThrow(/outside the repo root/);
  });
  it("throws on a ../ spec.path that escapes the repo", () => {
    expect(() => destDirForExtension("@x/y", { path: "../../escape" }, "/repo")).toThrow(/outside the repo root/);
  });
});

describe("extensionEnvOverrideVarFor", () => {
  it("maps to CINATRA_<NAME>_REPO_URL", () => {
    expect(extensionEnvOverrideVarFor("@cinatra-ai/resend-connector")).toBe("CINATRA_RESEND_CONNECTOR_REPO_URL");
  });
});

describe("parseDevExtensionFlags + selectEntries", () => {
  const config = {
    "@cinatra-ai/resend-connector": { url: "u1" },
    "@cinatra-ai/email-outreach-agent": { url: "u2" },
    "@cinatra-ai/default-artifact": { url: "u3" },
  };
  it("--kind filters by derived kind", () => {
    const flags = parseDevExtensionFlags(["--kind", "connector,artifact"]);
    const kinds = { "resend-connector": "connector", "email-outreach-agent": "agent", "default-artifact": "artifact" };
    const readFile = (p) => JSON.stringify({ cinatra: { kind: kinds[path.basename(path.dirname(p))] } });
    const sel = selectEntries(config, flags, { targetRoot: "/repo", readFile }).map((e) => e.pkgName);
    expect(sel.sort()).toEqual(["@cinatra-ai/default-artifact", "@cinatra-ai/resend-connector"]);
  });
  it("--select matches full OR short name", () => {
    const flags = parseDevExtensionFlags(["--select", "resend-connector"]);
    expect(selectEntries(config, flags).map((e) => e.pkgName)).toEqual(["@cinatra-ai/resend-connector"]);
  });
  it("--exclude drops matches", () => {
    const flags = parseDevExtensionFlags(["--exclude", "@cinatra-ai/email-outreach-agent"]);
    const sel = selectEntries(config, flags).map((e) => e.pkgName);
    expect(sel).not.toContain("@cinatra-ai/email-outreach-agent");
    expect(sel).toHaveLength(2);
  });
  it("--jobs parses to a positive int (default 1)", () => {
    expect(parseDevExtensionFlags(["--jobs", "4"]).jobs).toBe(4);
    expect(parseDevExtensionFlags([]).jobs).toBe(1);
    expect(parseDevExtensionFlags(["--jobs", "0"]).jobs).toBe(1);
  });
});

describe("readDevExtensionsConfig", () => {
  it("returns null for an empty cinatra.devExtensions (the inert default)", () => {
    const readFile = () => JSON.stringify({ cinatra: { devExtensions: {} } });
    expect(readDevExtensionsConfig("/repo", readFile)).toEqual({});
    // syncCinatraDevExtensions then no-ops:
  });
  it("no-ops (skipped:no-config) when devExtensions is empty", async () => {
    const readFile = () => JSON.stringify({ cinatra: { devExtensions: {} } });
    const r = await syncCinatraDevExtensions({ repoRoot: "/repo", targetRoot: "/repo", deps: { readFile } });
    expect(r).toEqual({ skipped: true, reason: "no-config" });
  });
});

describe("dirty-tree remediation points at the extension force flag", () => {
  it("a dirty extension checkout is told to use --force (not --force-dev-apps)", async () => {
    const dest = path.resolve("/repo/extensions/cinatra-ai/resend-connector");
    const logs = [];
    const deps = {
      readFile: (p) =>
        p === path.join(dest, "package.json")
          ? JSON.stringify({ cinatra: { kind: "connector" } })
          : JSON.stringify({ cinatra: { devExtensions: { "@cinatra-ai/resend-connector": { url: "https://github.com/cinatra-ai/resend-connector.git", branch: "main" } } } }),
      exists: (p) => p === dest || p === path.join(dest, ".git"),
      readdir: () => ["x"],
      mkdirp: () => {},
      git: (args) => {
        const j = args.join(" ");
        if (j === "remote get-url origin") return "https://github.com/cinatra-ai/resend-connector.git";
        if (j === "rev-parse --abbrev-ref HEAD") return "main";
        if (j === "status --porcelain") return " M file\n"; // dirty
        return "";
      },
    };
    const r = await syncCinatraDevExtensions({ repoRoot: "/repo", targetRoot: "/repo", argv: [], env: {}, log: (m) => logs.push(m), deps });
    expect(r.results[0].action).toBe("skipped-dirty");
    const joined = logs.join("\n");
    expect(joined).toContain("--force");
    expect(joined).not.toContain("--force-dev-apps");
  });
});

describe("partial deps injection merges with defaultRepoSyncDeps (regression)", () => {
  it("injecting readFile (NO exists/mkdirp/readdir) still works — fills git ops from defaults", async () => {
    // Regression for a bug where `deps ?? defaultRepoSyncDeps()`
    // used the partial `deps` verbatim, so `syncOneRepo` threw
    // `deps.exists is not a function`. Here we inject ONLY `readFile` + a fake
    // `git` and OMIT exists/mkdirp/readdir. The clone path needs `exists`
    // (→ default real-fs, false on a fresh tmp path → clone) + `mkdirp`; the new
    // merge fills them from defaultRepoSyncDeps, so this passes — the old code would throw.
    const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "cinatra-merge-"));
    const gitCalls = [];
    const deps = {
      readFile: (p) =>
        p.endsWith(path.join("extensions", "cinatra-ai", "resend-connector", "package.json"))
          ? JSON.stringify({ cinatra: { kind: "connector" } })
          : JSON.stringify({ cinatra: { devExtensions: { "@cinatra-ai/resend-connector": { url: "/nonexistent/repo.git", branch: "main" } } } }),
      git: (args) => {
        gitCalls.push(args.join(" "));
        return "";
      },
    };
    try {
      const r = await syncCinatraDevExtensions({ repoRoot: tmpRoot, targetRoot: tmpRoot, argv: [], env: {}, deps, log: () => {} });
      expect(r.results[0].action).toBe("cloned");
      expect(gitCalls.some((g) => g.startsWith("clone --branch main"))).toBe(true);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

// One REAL git integration (mocks for the matrix + one real clone/pull).
describe("syncCinatraDevExtensions — real bare-git clone + ff-only pull", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "cinatra-devext-"));
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));
  const git = (args, cwd) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

  it("clones an absent slot then fast-forwards on a second run", () => {
    // 1) build an upstream repo + a bare origin
    const upstream = path.join(tmp, "upstream");
    mkdirSync(upstream, { recursive: true });
    git(["init", "-q", "-b", "main"], upstream);
    git(["config", "user.email", "t@t"], upstream);
    git(["config", "user.name", "t"], upstream);
    writeFileSync(path.join(upstream, "package.json"), JSON.stringify({ name: "@cinatra-ai/resend-connector", cinatra: { kind: "connector" } }));
    git(["add", "-A"], upstream);
    git(["commit", "-q", "-m", "v0.1.0"], upstream);
    const bare = path.join(tmp, "origin.git");
    git(["clone", "-q", "--bare", upstream, bare], tmp);
    // point upstream at the bare so later commits can be pushed to it
    git(["remote", "add", "origin", bare], upstream);

    // 2) repoRoot carries the config; targetRoot is where slots materialize
    const repoRoot = path.join(tmp, "repo");
    mkdirSync(repoRoot, { recursive: true });
    writeFileSync(
      path.join(repoRoot, "package.json"),
      JSON.stringify({ cinatra: { devExtensions: { "@cinatra-ai/resend-connector": { url: bare, branch: "main" } } } }),
    );

    const dest = path.join(repoRoot, "extensions/cinatra-ai/resend-connector");

    // first run → clone
    const logs = [];
    return syncCinatraDevExtensions({ repoRoot, targetRoot: repoRoot, argv: [], env: {}, log: (m) => logs.push(m) }).then((r1) => {
      expect(r1.results[0].action).toBe("cloned");
      expect(existsSync(path.join(dest, "package.json"))).toBe(true);

      // advance upstream → push to bare
      writeFileSync(path.join(upstream, "NEW.txt"), "x");
      git(["add", "-A"], upstream);
      git(["commit", "-q", "-m", "second"], upstream);
      git(["push", "-q", "origin", "main"], upstream);

      // second run on a clean checkout → ff-only update
      return syncCinatraDevExtensions({ repoRoot, targetRoot: repoRoot, argv: [], env: {}, log: () => {} }).then((r2) => {
        expect(r2.results[0].action).toBe("updated"); // ff-only pull, not a re-clone
        expect(existsSync(path.join(dest, "NEW.txt"))).toBe(true);
      });
    });
  });
});

// ---------------------------------------------------------------------------
// Pinned mode (cinatra#141): lock loading + sha plumbing
// ---------------------------------------------------------------------------

describe("loadDevExtensionPins — fail-closed lock partition", () => {
  const SHA_A = "a".repeat(40);
  const SHA_B = "b".repeat(40);
  const REQ_URL = "https://github.com/cinatra-ai/nango-connector.git";
  const DEV_URL = "https://github.com/cinatra-ai/resend-connector.git";

  /** readFile double serving package.json + the two locks from plain objects. */
  const makeReadFile = ({ config, required, dev }) => (p) => {
    if (p.endsWith("cinatra-required-extensions.lock.json")) {
      if (required === undefined) throw new Error("ENOENT");
      return JSON.stringify(required);
    }
    if (p.endsWith("cinatra-dev-extensions.lock.json")) {
      if (dev === undefined) throw new Error("ENOENT");
      return JSON.stringify(dev);
    }
    return JSON.stringify({ cinatra: { devExtensions: config } });
  };

  const baseConfig = {
    "@cinatra-ai/nango-connector": { url: REQ_URL },
    "@cinatra-ai/resend-connector": { url: DEV_URL },
  };
  const baseRequired = {
    packages: [{ packageName: "@cinatra-ai/nango-connector", repo: "cinatra-ai/nango-connector", resolvedSha: SHA_A }],
  };
  const baseDev = {
    packages: [{ packageName: "@cinatra-ai/resend-connector", repo: "cinatra-ai/resend-connector", resolvedSha: SHA_B }],
  };

  it("merges both locks; each pin remembers its source lock", () => {
    const pins = loadDevExtensionPins("/repo", makeReadFile({ config: baseConfig, required: baseRequired, dev: baseDev }));
    expect(pins.get("@cinatra-ai/nango-connector")).toMatchObject({ sha: SHA_A, source: "cinatra-required-extensions.lock.json" });
    expect(pins.get("@cinatra-ai/resend-connector")).toMatchObject({ sha: SHA_B, source: "cinatra-dev-extensions.lock.json" });
  });

  it("a missing dev lock is a hard error (never degrades to tip-tracking)", () => {
    expect(() =>
      loadDevExtensionPins("/repo", makeReadFile({ config: baseConfig, required: baseRequired, dev: undefined })),
    ).toThrow(/could not be read/);
  });

  it("a package pinned in BOTH locks is refused (single authority for the required set)", () => {
    const dev = { packages: [...baseDev.packages, { packageName: "@cinatra-ai/nango-connector", repo: "cinatra-ai/nango-connector", resolvedSha: SHA_B }] };
    expect(() => loadDevExtensionPins("/repo", makeReadFile({ config: baseConfig, required: baseRequired, dev }))).toThrow(
      /BOTH locks/,
    );
  });

  it("a dev-lock entry that is not a cinatra.devExtensions entry is a stale pin (refused)", () => {
    const dev = { packages: [...baseDev.packages, { packageName: "@cinatra-ai/gone-connector", repo: "cinatra-ai/gone-connector", resolvedSha: SHA_B }] };
    expect(() => loadDevExtensionPins("/repo", makeReadFile({ config: baseConfig, required: baseRequired, dev }))).toThrow(
      /stale pin/,
    );
  });

  it("a config entry with no pin in either lock is refused (fail-closed completeness)", () => {
    const config = { ...baseConfig, "@cinatra-ai/new-connector": { url: "https://github.com/cinatra-ai/new-connector.git" } };
    expect(() => loadDevExtensionPins("/repo", makeReadFile({ config, required: baseRequired, dev: baseDev }))).toThrow(
      /no pin in/,
    );
  });

  it("a lock repo slug contradicting the COMMITTED config URL is refused (retarget without re-pin)", () => {
    const dev = { packages: [{ packageName: "@cinatra-ai/resend-connector", repo: "cinatra-ai/other-repo", resolvedSha: SHA_B }] };
    expect(() => loadDevExtensionPins("/repo", makeReadFile({ config: baseConfig, required: baseRequired, dev }))).toThrow(
      /retargeted/,
    );
  });

  it("a local (file://) config URL skips the slug cross-check (test fixtures)", () => {
    const config = { ...baseConfig, "@cinatra-ai/resend-connector": { url: "file:///tmp/fixture.git" } };
    const pins = loadDevExtensionPins("/repo", makeReadFile({ config, required: baseRequired, dev: baseDev }));
    expect(pins.get("@cinatra-ai/resend-connector").sha).toBe(SHA_B);
  });

  it("a DUPLICATE pin within one lock is refused (the merge must never be order-dependent)", () => {
    const dev = { packages: [...baseDev.packages, { ...baseDev.packages[0], resolvedSha: SHA_A }] };
    expect(() => loadDevExtensionPins("/repo", makeReadFile({ config: baseConfig, required: baseRequired, dev }))).toThrow(
      /duplicate pin/,
    );
  });

  it("a malformed resolvedSha is refused at lock-read time", () => {
    const dev = { packages: [{ packageName: "@cinatra-ai/resend-connector", repo: "cinatra-ai/resend-connector", resolvedSha: "deadbeef" }] };
    expect(() => loadDevExtensionPins("/repo", makeReadFile({ config: baseConfig, required: baseRequired, dev }))).toThrow(
      /40-hex/,
    );
  });

  it("an EMPTY dev lock is legal when the required lock covers the whole universe", () => {
    const config = { "@cinatra-ai/nango-connector": { url: REQ_URL } };
    const pins = loadDevExtensionPins("/repo", makeReadFile({ config, required: baseRequired, dev: { packages: [] } }));
    expect(pins.size).toBe(1);
  });

  it("lock filename constants stay in lockstep with prod acquisition", async () => {
    const prod = await import("../prod-extension-acquisition.mjs");
    expect(REQUIRED_EXTENSIONS_LOCK_FILENAME).toBe(prod.LOCK_FILENAME);
  });
});

describe("syncCinatraDevExtensions --pinned — sha plumbing + override semantics", () => {
  const SHA_B = "b".repeat(40);
  const DEV_URL = "https://github.com/example-vendor/resend-connector.git";
  const config = { "@example-vendor/resend-connector": { url: DEV_URL } };
  const required = {
    packages: [{ packageName: "@cinatra-ai/anthropic-connector", repo: "cinatra-ai/anthropic-connector", resolvedSha: "a".repeat(40) }],
  };
  const dev = {
    packages: [{ packageName: "@example-vendor/resend-connector", repo: "example-vendor/resend-connector", resolvedSha: SHA_B }],
  };
  // Required-lock packages need not be cinatra.devExtensions entries (prod-only
  // packages are simply not cloned back), so `required` above referencing a
  // package outside `config` must be accepted.
  const makeDeps = (gitCalls) => ({
    readFile: (p) => {
      if (p.endsWith("cinatra-required-extensions.lock.json")) return JSON.stringify(required);
      if (p.endsWith("cinatra-dev-extensions.lock.json")) return JSON.stringify(dev);
      if (p.endsWith(path.join("extensions", "example-vendor", "resend-connector", "package.json"))) {
        return JSON.stringify({ cinatra: { kind: "connector" } });
      }
      return JSON.stringify({ cinatra: { devExtensions: config } });
    },
    exists: () => false, // absent slot → clone path
    readdir: () => [],
    mkdirp: () => {},
    git: (args) => {
      gitCalls.push(args.join(" "));
      if (args.join(" ") === "rev-parse HEAD") return SHA_B;
      if (args[0] === "cat-file") return ""; // commit present after clone
      return "";
    },
  });

  it("--pinned clones then detaches at the dev-lock sha", async () => {
    const gitCalls = [];
    const r = await syncCinatraDevExtensions({
      repoRoot: "/repo",
      targetRoot: "/repo",
      argv: ["--pinned"],
      env: {},
      log: () => {},
      deps: makeDeps(gitCalls),
    });
    expect(r.results[0]).toMatchObject({ action: "cloned", pinnedSha: SHA_B });
    expect(gitCalls).toContain(`checkout --detach ${SHA_B}`);
  });

  it("a CINATRA_*_REPO_URL override is only an ALTERNATE REMOTE — the pin still applies", async () => {
    const gitCalls = [];
    const override = "https://github.com/somefork/resend-connector.git";
    const r = await syncCinatraDevExtensions({
      repoRoot: "/repo",
      targetRoot: "/repo",
      argv: ["--pinned"],
      env: { CINATRA_RESEND_CONNECTOR_REPO_URL: override },
      log: () => {},
      deps: makeDeps(gitCalls),
    });
    // clone goes to the override remote, but the checkout is still the pin —
    // and the lock-vs-config slug check used the COMMITTED url, not the override.
    expect(gitCalls.some((g) => g.startsWith("clone") && g.includes(override))).toBe(true);
    expect(gitCalls).toContain(`checkout --detach ${SHA_B}`);
    expect(r.results[0].pinnedSha).toBe(SHA_B);
  });

  it("--shallow is parsed as a flag of its own (cinatra#4484)", () => {
    expect(parseDevExtensionFlags(["--pinned", "--shallow"]).shallow).toBe(true);
    expect(parseDevExtensionFlags(["--pinned"]).shallow).toBe(false);
  });

  it("--pinned --shallow fetches the dev-lock sha at depth 1 instead of cloning the branch (cinatra#4484)", async () => {
    const gitCalls = [];
    const prunes = [];
    const r = await syncCinatraDevExtensions({
      repoRoot: "/repo",
      targetRoot: "/repo",
      argv: ["--pinned", "--shallow"],
      env: { CI: "true" },
      log: () => {},
      deps: {
        ...makeDeps(gitCalls),
        pruneToDeclaredCheckouts: ({ extRoot, declaredDests }) => prunes.push({ extRoot, declaredDests, gitCallsBefore: gitCalls.length }),
      },
    });
    // The tree is pruned to the declared checkouts once, before any git call.
    expect(prunes).toEqual([
      { extRoot: "/repo/extensions", declaredDests: ["/repo/extensions/example-vendor/resend-connector"], gitCallsBefore: 0 },
    ]);
    expect(r.results[0]).toMatchObject({ action: "cloned", pinnedSha: SHA_B });
    expect(gitCalls).toContain(`fetch --quiet --depth 1 --no-tags origin ${SHA_B}`);
    expect(gitCalls.some((g) => g.startsWith("clone"))).toBe(false);
    expect(gitCalls).toContain(`checkout --quiet --detach ${SHA_B}`);
  });

  it("--pinned --shallow refuses --select, --kind and --exclude before any prune or git call: every declared checkout is rebuilt (cinatra#4484)", async () => {
    for (const filter of [
      ["--select", "resend-connector"],
      ["--select", "no-such-extension"],
      ["--kind", "connector"],
      ["--exclude", "no-such-extension"],
    ]) {
      const gitCalls = [];
      const prunes = [];
      await expect(
        syncCinatraDevExtensions({
          repoRoot: "/repo",
          targetRoot: "/repo",
          argv: ["--pinned", "--shallow", ...filter],
          env: { CI: "true" },
          log: () => {},
          deps: { ...makeDeps(gitCalls), pruneToDeclaredCheckouts: (a) => prunes.push(a) },
        }),
        filter.join(" "),
      ).rejects.toThrow(/--shallow rebuilds every declared checkout: --select, --kind and --exclude are refused/);
      expect(gitCalls, filter.join(" ")).toEqual([]);
      expect(prunes, filter.join(" ")).toEqual([]);
    }
  });

  it("--pinned --shallow with an empty filter value is no filter: every declared checkout is rebuilt (cinatra#4484)", async () => {
    for (const filter of [["--select", ""], ["--select", ","], ["--select"]]) {
      const gitCalls = [];
      const prunes = [];
      const r = await syncCinatraDevExtensions({
        repoRoot: "/repo",
        targetRoot: "/repo",
        argv: ["--pinned", "--shallow", ...filter],
        env: { CI: "true" },
        log: () => {},
        deps: { ...makeDeps(gitCalls), pruneToDeclaredCheckouts: (a) => prunes.push(a) },
      });
      expect(prunes.length, filter.join(" ")).toBe(1);
      expect(r.results.map((x) => x.pkgName), filter.join(" ")).toEqual(["@example-vendor/resend-connector"]);
      expect(gitCalls, filter.join(" ")).toContain(`fetch --quiet --depth 1 --no-tags origin ${SHA_B}`);
    }
  });

  it("--pinned without --shallow never prunes the tree (cinatra#4484)", async () => {
    const prunes = [];
    await syncCinatraDevExtensions({
      repoRoot: "/repo",
      targetRoot: "/repo",
      argv: ["--pinned"],
      env: { CI: "true" },
      log: () => {},
      deps: { ...makeDeps([]), pruneToDeclaredCheckouts: (a) => prunes.push(a) },
    });
    expect(prunes).toEqual([]);
  });

  it("--pinned --shallow outside CI is refused before any git call: it replaces every checkout (cinatra#4484)", async () => {
    for (const env of [{}, { CI: "1" }, { CI: "false" }]) {
      const gitCalls = [];
      await expect(
        syncCinatraDevExtensions({
          repoRoot: "/repo",
          targetRoot: "/repo",
          argv: ["--pinned", "--shallow"],
          env,
          log: () => {},
          deps: makeDeps(gitCalls),
        }),
      ).rejects.toThrow(/--shallow runs in CI only/);
      expect(gitCalls).toEqual([]);
    }
  });

  it("--shallow without --pinned is refused before any git call (cinatra#4484)", async () => {
    const gitCalls = [];
    await expect(
      syncCinatraDevExtensions({
        repoRoot: "/repo",
        targetRoot: "/repo",
        argv: ["--shallow"],
        env: {},
        log: () => {},
        deps: makeDeps(gitCalls),
      }),
    ).rejects.toThrow(/--shallow requires --pinned/);
    expect(gitCalls).toEqual([]);
  });

  it("--pinned + --force are mutually exclusive", async () => {
    await expect(
      syncCinatraDevExtensions({
        repoRoot: "/repo",
        targetRoot: "/repo",
        argv: ["--pinned", "--force"],
        env: {},
        log: () => {},
        deps: makeDeps([]),
      }),
    ).rejects.toThrow(/mutually exclusive/);
  });

  it("without --pinned the locks are consulted BEST-EFFORT only — unreadable locks degrade, tip-tracking unchanged", async () => {
    // cinatra#1136: non-pinned mode now RESOLVES the committed pins so a
    // companion left DETACHED at a previous lock sha can be re-pinned to the
    // CURRENT lock. The read is best-effort: this fixture has NO lock files,
    // and the sync must neither throw nor detach — a fresh clone stays
    // tip-tracking exactly as before.
    const lockReads = [];
    const gitCalls = [];
    const deps = makeDeps(gitCalls);
    const innerRead = deps.readFile;
    deps.readFile = (p) => {
      if (p.includes(".lock.json")) lockReads.push(p);
      return innerRead(p);
    };
    const r = await syncCinatraDevExtensions({ repoRoot: "/repo", targetRoot: "/repo", argv: [], env: {}, log: () => {}, deps });
    expect(r.results[0].action).toBe("cloned");
    // The best-effort resolution attempts the lock read…
    expect(lockReads.some((p) => p.includes("cinatra-required-extensions.lock.json"))).toBe(true);
    // …but an unreadable lock never fails the sync and never detaches a
    // tip-tracking checkout.
    expect(gitCalls.some((g) => g.startsWith("checkout --detach"))).toBe(false);
  });
});

describe("pruneToDeclaredCheckouts — a --shallow sync keeps only the declared checkouts (cinatra#4484)", () => {
  const work = mkdtempSync(path.join(os.tmpdir(), "prune-declared-"));
  afterAll(() => rmSync(work, { recursive: true, force: true }));
  let n = 0;
  const fresh = () => {
    n += 1;
    const root = path.join(work, `case-${n}`);
    const ext = path.join(root, "extensions");
    mkdirSync(path.join(ext, "example-vendor", "kept-connector", "src"), { recursive: true });
    writeFileSync(path.join(ext, "example-vendor", "kept-connector", "src", "a.txt"), "kept\n");
    mkdirSync(path.join(ext, "example-vendor", "kept-agent"), { recursive: true });
    const outside = path.join(root, "outside");
    mkdirSync(outside);
    writeFileSync(path.join(outside, "package.json"), "{}\n");
    return { root, ext, outside, declared: [path.join(ext, "example-vendor", "kept-connector"), path.join(ext, "example-vendor", "kept-agent")] };
  };
  const tree = (ext) =>
    readdirSync(ext, { recursive: true })
      .map(String)
      .sort();

  it("removes undeclared directories, files, symlinks and dot entries, keeps the declared checkouts and never follows a link", () => {
    const { ext, outside, declared } = fresh();
    // An undeclared restored repository with a planted fsmonitor: removed without any git call.
    const planted = path.join(ext, "example-vendor", "planted-connector");
    mkdirSync(planted);
    execFileSync("git", ["init", "-q", planted]);
    const marker = path.join(outside, "ran");
    execFileSync("git", ["-C", planted, "config", "core.fsmonitor", `touch ${marker}`]);
    symlinkSync(outside, path.join(ext, "example-vendor", "linked-connector"));
    writeFileSync(path.join(ext, "example-vendor", "stray.json"), "{}\n");
    mkdirSync(path.join(ext, "example-vendor", ".kept-connector.restored"));
    mkdirSync(path.join(ext, "other-vendor", "x-connector"), { recursive: true });
    writeFileSync(path.join(ext, "README.md"), "x\n");
    const lines = [];
    const removed = pruneToDeclaredCheckouts({ extRoot: ext, declaredDests: declared, log: (m) => lines.push(m) });
    expect(removed.sort()).toEqual(
      [
        "README.md",
        "example-vendor/.kept-connector.restored",
        "example-vendor/linked-connector",
        "example-vendor/planted-connector",
        "example-vendor/stray.json",
        "other-vendor",
      ].sort(),
    );
    expect(tree(ext)).toEqual(["example-vendor", "example-vendor/kept-agent", "example-vendor/kept-connector", "example-vendor/kept-connector/src", "example-vendor/kept-connector/src/a.txt"]);
    expect(readFileSync(path.join(ext, "example-vendor", "kept-connector", "src", "a.txt"), "utf8")).toBe("kept\n");
    // The link was removed, not its target.
    expect(existsSync(path.join(outside, "package.json"))).toBe(true);
    expect(existsSync(marker)).toBe(false);
    expect(lines).toHaveLength(6);
  });

  it("a symlinked declared checkout or scope directory is removed, its target kept", () => {
    const { root, ext, outside, declared } = fresh();
    rmSync(path.join(ext, "example-vendor", "kept-agent"), { recursive: true });
    symlinkSync(outside, path.join(ext, "example-vendor", "kept-agent"));
    expect(pruneToDeclaredCheckouts({ extRoot: ext, declaredDests: declared })).toEqual(["example-vendor/kept-agent"]);
    const ext2 = path.join(root, "ext2");
    mkdirSync(ext2);
    symlinkSync(path.join(ext, "example-vendor"), path.join(ext2, "example-vendor"));
    expect(pruneToDeclaredCheckouts({ extRoot: ext2, declaredDests: [path.join(ext2, "example-vendor", "kept-connector")] })).toEqual([
      "example-vendor",
    ]);
    expect(lstatSync(path.join(ext, "example-vendor", "kept-connector")).isDirectory()).toBe(true);
    expect(existsSync(path.join(outside, "package.json"))).toBe(true);
  });

  it("an extensions/ that cannot be read is an error, never taken for absent", () => {
    const { outside } = fresh();
    // lstat answers ENOTDIR: the parent is a file.
    const extRoot = path.join(outside, "package.json", "extensions");
    expect(() => pruneToDeclaredCheckouts({ extRoot, declaredDests: [] })).toThrow(/ENOTDIR/);
  });

  it("a regular file where a declared checkout belongs is removed, and a hostile entry name is logged escaped", () => {
    const { ext, declared } = fresh();
    rmSync(path.join(ext, "example-vendor", "kept-agent"), { recursive: true });
    writeFileSync(path.join(ext, "example-vendor", "kept-agent"), "not a checkout\n");
    mkdirSync(path.join(ext, "example-vendor", "evil\n::error::forged"));
    const lines = [];
    const removed = pruneToDeclaredCheckouts({ extRoot: ext, declaredDests: declared, log: (m) => lines.push(m) });
    expect(removed.sort()).toEqual(["example-vendor/evil\n::error::forged", "example-vendor/kept-agent"].sort());
    expect(lines).toHaveLength(2);
    // One line per removal: a newline in a restored name never starts a line of its own.
    for (const l of lines) expect(l).not.toMatch(/\n/);
    expect(lines.some((l) => l.includes(String.raw`evil\n::error::forged`))).toBe(true);
  });

  it("an absent extensions/ is left absent; a symlinked extensions/ is removed, its target kept", () => {
    const { root, outside } = fresh();
    expect(pruneToDeclaredCheckouts({ extRoot: path.join(root, "nothing-here"), declaredDests: [] })).toEqual([]);
    const linked = path.join(root, "linked-ext");
    symlinkSync(outside, linked);
    expect(pruneToDeclaredCheckouts({ extRoot: linked, declaredDests: [] })).toEqual(["."]);
    expect(existsSync(linked)).toBe(false);
    expect(existsSync(path.join(outside, "package.json"))).toBe(true);
  });
});

describe("syncCinatraDevExtensions — a devExtensions entry naming a skillFolder (cinatra#5320)", () => {
  const work = mkdtempSync(path.join(os.tmpdir(), "devext-skill-folder-"));
  afterAll(() => rmSync(work, { recursive: true, force: true }));
  const PKG = "@example-org/sample-guide-skill";
  const SHA = "c".repeat(40);
  const repoName = `example-skills-${SHA}`;

  // A third-party repository with the skill in one folder, as a codeload archive.
  function upstreamArchive() {
    const src = path.join(work, "upstream");
    const folder = path.join(src, repoName, "skills", "sample-guide");
    mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(src, repoName, "README.md"), "# skills\n");
    writeFileSync(path.join(folder, "SKILL.md"), "---\nname: sample-guide\n---\nGuide.\n");
    const file = path.join(work, "upstream.tgz");
    tar.c({ gzip: true, cwd: src, file, sync: true, portable: true }, [repoName]);
    return { gz: readFileSync(file), treeSha256: computeTreeSha256FromDir(folder) };
  }

  function workspace(lockFolder) {
    const { gz, treeSha256 } = upstreamArchive();
    const root = mkdtempSync(path.join(work, "root-"));
    writeFileSync(
      path.join(root, "package.json"),
      JSON.stringify({
        cinatra: {
          devExtensions: {
            [PKG]: { url: "https://github.com/example-org/example-skills.git", skillFolder: "skills/sample-guide" },
          },
        },
      }),
    );
    const entry = { packageName: PKG, repo: "example-org/example-skills", resolvedSha: SHA, packageVersion: "1.0.0", skillFolder: lockFolder, treeSha256 };
    writeFileSync(path.join(root, REQUIRED_EXTENSIONS_LOCK_FILENAME), JSON.stringify({ schemaVersion: 1, packages: [entry] }));
    writeFileSync(path.join(root, "cinatra-dev-extensions.lock.json"), JSON.stringify({ schemaVersion: 1, packages: [] }));
    const fetchImpl = async () => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      body: (async function* () {
        yield gz;
      })(),
    });
    const deps = {
      fetchImpl,
      git: () => {
        throw new Error("git must not run for a skill folder");
      },
    };
    return { root, deps };
  }

  it("acquires the folder from the required-lock entry, never cloning the repository", async () => {
    // red-first-expect: git must not run for a skill folder
    const { root, deps } = workspace("skills/sample-guide");
    await expect(
      syncCinatraDevExtensions({ repoRoot: root, targetRoot: root, argv: ["--pinned"], log: () => {}, deps }),
    ).resolves.toMatchObject({ results: [{ pkgName: PKG, action: "downloaded", kind: "skill" }] });
    const dest = path.join(root, "extensions", "example-org", "sample-guide-skill");
    expect(JSON.parse(readFileSync(path.join(dest, "package.json"), "utf8"))).toMatchObject({ name: PKG, cinatra: { kind: "skill" } });
    expect(existsSync(path.join(dest, "skills", "sample-guide", "SKILL.md"))).toBe(true);
    expect(existsSync(path.join(dest, "README.md"))).toBe(false);
  });

  it("refuses when the required lock pins another folder for the package", async () => {
    // red-first-expect: git must not run for a skill folder
    const { root, deps } = workspace("skills/other-guide");
    await expect(
      syncCinatraDevExtensions({ repoRoot: root, targetRoot: root, argv: [], log: () => {}, deps }),
    ).rejects.toThrow(/names skillFolder "skills\/sample-guide" but .* pins skillFolder "skills\/other-guide"/);
  });
});
