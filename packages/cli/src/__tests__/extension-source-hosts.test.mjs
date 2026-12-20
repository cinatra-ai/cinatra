import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  DEFAULT_ARCHIVE_HOST,
  GIT_HOSTS_ENV,
  allowedGitHosts,
  archiveHostOf,
  archiveUrlFor,
  sourceHostDefect,
} from "../extension-source-hosts.mjs";

const SHA = "c".repeat(40);
const entry = (extra = {}) => ({ repo: "made-up-org/made-up-pack", resolvedSha: SHA, ...extra });

describe("the archive host of a lock entry (cinatra#5070)", () => {
  it("is the default one when the entry names none, so an existing lock reads as it did", () => {
    expect(archiveHostOf(entry())).toBe(DEFAULT_ARCHIVE_HOST);
    expect(archiveUrlFor(entry())).toBe(`https://codeload.github.com/made-up-org/made-up-pack/tar.gz/${SHA}`);
  });

  it("is the host the entry names", () => {
    expect(archiveUrlFor(entry({ archiveHost: "mirror.example.test" }))).toBe(
      `https://mirror.example.test/made-up-org/made-up-pack/tar.gz/${SHA}`,
    );
    expect(archiveUrlFor(entry({ archiveHost: "mirror.example.test:8443" }))).toBe(
      `https://mirror.example.test:8443/made-up-org/made-up-pack/tar.gz/${SHA}`,
    );
  });

  it("refuses a value that is not a bare host name", () => {
    for (const bad of ["https://mirror.example.test", "mirror.example.test/x", "a@mirror.example.test", "MIRROR.example.test", "", 7, null]) {
      expect(sourceHostDefect(bad), String(bad)).not.toBeNull();
      expect(() => archiveUrlFor(entry({ archiveHost: bad })), String(bad)).toThrow(/archiveHost/);
    }
  });
});

describe("the git hosts of the dev sync", () => {
  it("are the default one, plus the names in the environment variable", () => {
    expect(allowedGitHosts({})).toEqual(["github.com"]);
    expect(allowedGitHosts({ [GIT_HOSTS_ENV]: "git.mirror.example.test, other.example.test" })).toEqual([
      "github.com",
      "git.mirror.example.test",
      "other.example.test",
    ]);
  });

  it("ignores a name that is not a bare host name", () => {
    expect(allowedGitHosts({ [GIT_HOSTS_ENV]: "https://x.example.test,a@b.example.test,ok.example.test" })).toEqual([
      "github.com",
      "ok.example.test",
    ]);
  });
});

describe("the two modules that fetch extension source name no host (cinatra#5070)", () => {
  const read = (name) => readFileSync(fileURLToPath(new URL(`../${name}`, import.meta.url)), "utf8");
  for (const file of ["prod-extension-acquisition.mjs", "dev-repo-sync.mjs"]) {
    it(`${file} holds no host literal`, () => {
      const text = read(file);
      expect(text).not.toMatch(/github\.com/i);
      expect(text).not.toMatch(/codeload\.[a-z0-9.-]+/i);
    });
  }
});
