import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Client } from "pg";
import { expect } from "vitest";

export type Job =
  | { action: "hold" }
  | { action: "archive" | "batch between packages" | "batch before its end" | "batch before its undo"; pkg: string };

export async function withLockChild(job: Job, run: (release: () => Promise<void>, kill: () => Promise<void>) => Promise<void>) {
  const dir = await mkdtemp(path.join(tmpdir(), "extension-lock-"));
  // Threads keep the database socket in the process we kill.
  const child = spawn(process.execPath, [
    "node_modules/vitest/vitest.mjs", "run", "--config", "vitest/integration/3031.config.ts",
    "--pool=threads", "--no-coverage", "extension-lifecycle-lock.integration.test.ts",
  ], {
    env: { ...process.env, EXTENSION_LOCK_CHILD: JSON.stringify({ ...job, dir, schema: process.env.SUPABASE_SCHEMA }) },
    stdio: "inherit",
  });
  const exit = once(child, "exit");
  const kill = async () => {
    child.kill("SIGKILL");
    expect((await exit)[1]).toBe("SIGKILL");
  };
  const release = async () => {
    await writeFile(path.join(dir, "go"), "");
    expect((await exit)[0]).toBe(0);
  };
  try {
    const ended = () => child.exitCode ?? child.signalCode;
    // The other process first loads the whole server.
    await expect.poll(() => existsSync(path.join(dir, "ready")) || ended() !== null, { timeout: 150_000 }).toBe(true);
    expect(ended()).toBeNull();
    await run(release, kill);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exit;
    await rm(dir, { recursive: true, force: true });
  }
}

export async function waitForLock(db: Client) {
  const deadline = Date.now() + 30_000;
  do {
    const { rows } = await db.query(`
      SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND granted AND objsubid = 1
        AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
        AND (classid::bigint << 32 | objid::bigint) = hashtextextended($1, 0)
    `, ["cinatra:extension-lifecycle:" + process.env.SUPABASE_SCHEMA]);
    if (rows.length) return rows[0].pid as number;
    await sleep(25);
  } while (Date.now() < deadline);
  expect.fail("Expected a matching Postgres lifecycle lock");
}
