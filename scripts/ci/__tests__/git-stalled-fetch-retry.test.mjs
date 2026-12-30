// cinatra#8270: a checkout fetch that gets no answer is ended by git's low-speed
// limit, and the next try succeeds. actions/checkout makes that next try; this
// test stands in for it with a second fetch. The limit is the one the workflows
// set, with a shorter time.
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const BUILD_IMAGE = fileURLToPath(new URL("../../../.github/workflows/build-image.yml", import.meta.url));

describe("a checkout fetch that stalls once (cinatra#8270)", () => {
  // red-first-pin: is ended early, and the next try succeeds
  it("is ended early, and the next try succeeds", async () => {
    const limit = String(parse(readFileSync(BUILD_IMAGE, "utf8")).env?.GIT_HTTP_LOW_SPEED_LIMIT);
    expect(limit).toBe("1000");
    const dir = mkdtempSync(path.join(tmpdir(), "stall-"));
    // No git setting of the person or the machine reaches the fixture.
    const gitEnv = { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: "1" };
    const git = (...args) => execFileSync("git", ["-c", "commit.gpgsign=false", ...args], { cwd: dir, stdio: "pipe", env: gitEnv });
    git("init", "-q", "source");
    git("-C", "source", "-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "-q", "--allow-empty", "-m", "one");
    git("clone", "-q", "--bare", "source", "served.git");
    git("-C", "served.git", "update-server-info");
    git("init", "-q", "work");
    let stalls = 1;
    let stalled = 0;
    const server = createServer((request, response) => {
      if (stalls > 0) {
        stalls -= 1;
        stalled += 1;
        return; // the request gets no answer
      }
      const file = path.join(dir, decodeURIComponent(new URL(request.url, "http://localhost").pathname));
      if (!existsSync(file) || !statSync(file).isFile()) return void response.writeHead(404).end();
      response.end(readFileSync(file));
    });
    await new Promise((resolve) => server.listen(0, "localhost", resolve));
    const url = `http://localhost:${server.address().port}/served.git`;
    // The form of the workflows' two values, with a time short enough for a test.
    const env = { ...gitEnv, GIT_HTTP_LOW_SPEED_LIMIT: limit, GIT_HTTP_LOW_SPEED_TIME: "2", GIT_TERMINAL_PROMPT: "0" };
    const fetch = () =>
      new Promise((resolve) => {
        const started = Date.now();
        execFile("git", ["-C", "work", "fetch", url, "HEAD"], { cwd: dir, env, timeout: 30_000 }, (error, _out, stderr) =>
          resolve({ ok: !error, seconds: (Date.now() - started) / 1000, stderr }),
        );
      });
    try {
      const first = await fetch();
      expect(first.ok).toBe(false);
      expect(first.stderr).toContain("too slow");
      expect(first.seconds).toBeLessThan(20);
      const second = await fetch();
      expect(second.ok, second.stderr).toBe(true);
      expect(stalled).toBe(1);
    } finally {
      server.closeAllConnections();
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 90_000);
});
