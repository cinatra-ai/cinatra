import { spawn } from "node:child_process";

export function startIndexerHandoff(env, launch = spawn) {
  try {
    const child = launch(process.execPath, [
      "--conditions=react-server", "--env-file-if-exists=.env.local", "--import", "tsx",
      "scripts/gen-graphiti-env.mjs", "--wait-for-application", "--",
      "docker", "compose", "-f", "docker-compose.yml", "-f", "docker-compose.dev.yml",
      "up", "-d", "graphiti",
    ], { env, stdio: "inherit", detached: true });
    child.on("error", () => {});
    child.unref();
    return () => {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
      try {
        // The process group includes compose even while the generator is waiting for it.
        process.kill(-child.pid, "SIGTERM");
      } catch {
        // Already exited.
      }
    };
  } catch {
    return () => {};
  }
}
