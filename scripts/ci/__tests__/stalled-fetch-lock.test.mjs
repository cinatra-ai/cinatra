// A git fetch that ends at its time limit leaves no .git/shallow.lock, so the next attempt succeeds (cinatra#8226).
//
// Real git against a remote on this machine that really stalls, for the two fetches of the gates that have a time
// limit. The machine's own git configuration may set any protocol version. Over HTTP, version 0 takes the lock in a
// process that is still there when `git fetch` has ended, so the two fetches ask for version 2 themselves.

import { existsSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fixtureGit, makeStallingCheckout } from "../../audit/__tests__/floor-base-fixture.mjs";
import { fetchBaseCommit } from "../../audit/lib/floor-base-guard.mjs";
import { fetchCoreCommit } from "../extension-suite-gate.mjs";

const TIME_LIMIT = 4_000;
const FETCHES = {
  "the extension suite gate": (o) => fetchCoreCommit({ repoRoot: o.root, sha: o.sha, env: {}, timeoutMs: TIME_LIMIT }),
  "the floor base guard": (o) => fetchBaseCommit({ repoRoot: o.root, commit: o.sha, timeoutMs: TIME_LIMIT }),
};

afterEach(() => vi.unstubAllEnvs());

describe.each(Object.keys(FETCHES))("the fetch of %s", (name) => {
  it.each([0, 2])("leaves no lock at its time limit, and the next attempt succeeds, on a machine set to protocol version %i", (version) => {
    const remote = makeStallingCheckout();
    try {
      const config = join(dirname(remote.root), "machine.gitconfig");
      writeFileSync(config, `[protocol]\n\tversion = ${version}\n`);
      vi.stubEnv("GIT_CONFIG_GLOBAL", config);
      for (const key of ["no_proxy", "NO_PROXY"]) vi.stubEnv(key, "localhost");
      const got = FETCHES[name](remote);
      // The pack was kept back while git had its lock, and the time limit ended the fetch, not the remote.
      expect(remote.events()).toEqual(["locked"]);
      expect(existsSync(join(remote.root, ".git", "shallow.lock")), "the ended attempt leaves no lock").toBe(false);
      expect(got, "the next attempt succeeds").toMatchObject({ ok: true });
      expect(fixtureGit(remote.root, ["cat-file", "-t", remote.sha]).trim()).toBe("commit");
    } finally {
      remote.cleanup();
    }
  }, 60_000);
});
