// Which addresses the development server listens on (cinatra#6989).
//
// By default only this computer reaches it. `CINATRA_DEV_LISTEN=network` opens
// it to the network, and an explicit `-H <address>` wins over both.
//
// Next.js gets the hostname `localhost`, because it builds `request.url` from it:
// with 127.0.0.1 a redirect would move a browser away from its session cookie.
// `--dns-result-order=ipv4first` makes `localhost` mean 127.0.0.1 before ::1.
//
// Containers call the application at `host.docker.internal`. Docker Desktop
// carries that name to the loopback address. On Linux it is the address of the
// default bridge (`docker0`), so the launcher opens a relay on that address.

import { execFileSync } from "node:child_process";
import net from "node:net";
import { networkInterfaces } from "node:os";
import { parseArgs } from "node:util";

export const DEV_LISTEN_ENV_VAR = "CINATRA_DEV_LISTEN";
export const DEV_LISTEN_NETWORK = "network";
export const LOOPBACK_ADDRESS = "127.0.0.1";
export const IPV4_FIRST_NODE_OPTION = "--dns-result-order=ipv4first";

/** The hostname and the port on a `next dev` command line. */
const statedOptions = (args) =>
  parseArgs({
    args,
    strict: false,
    options: { hostname: { type: "string", short: "H" }, port: { type: "string", short: "p" } },
  }).values;

/**
 * Where the server listens: `{ mode, address }`, with the mode `local` (the
 * default), `network` or `stated` (`-H`). No address means every interface.
 * Throws on a value of the variable that it does not know.
 */
export function resolveDevListen({ processEnv = {}, envFileValues = [], forwardedArgs = [] } = {}) {
  const value = [processEnv[DEV_LISTEN_ENV_VAR], ...envFileValues].map((raw) => raw?.trim()).find(Boolean);
  if (value && value !== DEV_LISTEN_NETWORK) {
    throw new Error(
      `${DEV_LISTEN_ENV_VAR}="${value}" is not an accepted value. Set it to ${DEV_LISTEN_NETWORK} to open the ` +
        "development server to the network, or leave it unset to listen on this computer only.",
    );
  }
  const { hostname } = statedOptions(forwardedArgs);
  if (hostname) return { mode: "stated", address: hostname };
  return value ? { mode: "network" } : { mode: "local", address: LOOPBACK_ADDRESS };
}

/** The port `next dev` uses: `-p`/`--port`, else PORT, else 3000. */
export function resolveDevPort({ processEnv = {}, forwardedArgs = [] } = {}) {
  return Number.parseInt(statedOptions(forwardedArgs).port ?? (processEnv.PORT || "3000"), 10);
}

const listen = (server, port, address) =>
  new Promise((resolve, reject) => {
    // The handler stays, so a later error of the listener does not end the launcher.
    server.on("error", reject);
    server.listen(port, address, () => resolve(server));
  });

/** Whether another program listens there. Any other error is for Next.js to report. */
export async function isPortInUse(port, address) {
  return listen(net.createServer(), port, address).then(
    (probe) => new Promise((resolve) => probe.close(() => resolve(false))),
    (error) => error.code === "EADDRINUSE",
  );
}

/** Resolves once the server accepts a connection on the loopback port. */
export async function serverAnswers(port) {
  for (let answers = false; !answers; ) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    const socket = net.connect({ host: LOOPBACK_ADDRESS, port });
    answers = await new Promise((resolve) => socket.on("connect", () => resolve(true)).on("error", () => resolve(false)));
    socket.destroy();
  }
}

/** What `host.docker.internal` means here, or undefined where no relay is needed. */
export function containerRoadAddress() {
  if (process.platform !== "linux") return undefined;
  try {
    // Not `networkInterfaces()`: it leaves out a `docker0` without a container.
    const answer = execFileSync("ip", ["-json", "-4", "address", "show", "dev", "docker0"], { stdio: "pipe" });
    return JSON.parse(answer)[0].addr_info[0].local;
  } catch {
    return undefined;
  }
}

/** Whether the address is in the subnet of a Docker bridge of this computer. */
export function isDockerBridgePeer(address, read = networkInterfaces) {
  try {
    const subnets = new net.BlockList();
    for (const [name, entries] of Object.entries(read())) {
      if (!/^(docker0|br-[0-9a-f]{12})$/.test(name)) continue;
      for (const { family, address: own, cidr } of entries) {
        if (family === "IPv4") subnets.addSubnet(own, Number(cidr.split("/")[1]));
      }
    }
    return subnets.check(address);
  } catch {
    return false;
  }
}

/** Open the relay for containers: from `address:port` to the server on the loopback port. */
export function openContainerRoad({ address, port, targetPort = port, isContainer = isDockerBridgePeer }) {
  const relay = net.createServer({ allowHalfOpen: true }, (inbound) => {
    inbound.on("error", () => inbound.destroy());
    if (!isContainer(inbound.remoteAddress)) return void inbound.destroy();
    // From the bridge address: the application trusts a loopback peer
    // (src/lib/request-peer.ts), and a container must not become one.
    const outbound = net.connect({ host: LOOPBACK_ADDRESS, port: targetPort, localAddress: address, allowHalfOpen: true });
    outbound.on("error", () => outbound.destroy());
    outbound.on("close", () => inbound.destroy());
    inbound.on("close", () => outbound.destroy());
    inbound.pipe(outbound).pipe(inbound);
  });
  return listen(relay, port, address);
}
