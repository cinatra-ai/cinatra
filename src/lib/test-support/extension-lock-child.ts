import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Client } from "pg";
import { expect } from "vitest";

export type Job =
  | { action: "hold" }
  | { action: "install with few connections"; pkg: string; url: string; started: boolean }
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

/** The transaction that has the lock. A lock that was given back and taken again has another one. */
export async function lockHolder(db: Client) {
  const { rows } = await db.query(`
    SELECT virtualtransaction FROM pg_locks WHERE locktype = 'advisory' AND granted AND objsubid = 1
      AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
      AND (classid::bigint << 32 | objid::bigint) = hashtextextended($1, 0)
  `, ["cinatra:extension-lifecycle:" + process.env.SUPABASE_SCHEMA]);
  return rows[0]?.virtualtransaction as string | undefined;
}
