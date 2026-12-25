// Which addresses the development server listens on (cinatra#6989).
//
// THE DEFAULT IS THIS COMPUTER ONLY. `next dev` without a hostname listens on
// every network interface. The launcher (scripts/dev-server.mjs) therefore hands
// it one. `CINATRA_DEV_LISTEN=network` opens the server to the network on
// purpose, and an explicit `-H <address>` on the command line wins over both.
//
// WHY `-H localhost` AND NOT `-H 127.0.0.1`
//
// Next.js builds `request.url` in a route handler from the hostname it was
// started with, not from the Host header. Without a hostname that is `localhost`,
// and it has to stay `localhost`: with `-H 127.0.0.1` an absolute redirect would
// move a browser from http://localhost to http://127.0.0.1, where its session
// cookie does not exist. But `localhost` can resolve to ::1 first, and then
// nothing answers on 127.0.0.1, the address the test suites and Docker Desktop
// use. So the server process also gets `--dns-result-order=ipv4first`, which
// makes it listen on 127.0.0.1.
//
// THE CONTAINER ROAD (Linux)
//
// The WayFlow, WordPress, Drupal and Plane containers call the application at
// `http://host.docker.internal:<port>`. Docker Desktop (macOS, Windows) carries
// that name to the computer's own loopback address, so nothing is needed there.
// On Linux `host-gateway` is the address of Docker's default bridge (`docker0`),
// where a loopback listener does not answer. The launcher therefore opens a
// second listener on exactly that address. It:
//
//   - is open only while the launcher's OWN server listens on that port of
//     127.0.0.1. When another program holds port 3000, `next dev` moves to the
//     next free port by itself, and it restarts its server process on its own;
//     without this check containers would reach the other program. The kernel's
//     socket table says who listens. It is read every second to open and close
//     the road, and again for every connection once it stands: the first byte
//     passes only when the listener is still the launcher's own server.
//   - accepts a connection only from the subnet of a Docker bridge of this
//     computer. The bridge address is one of the computer's own addresses, so
//     another computer could route to it; such a caller is disconnected.
//   - connects onwards FROM THE BRIDGE ADDRESS, never from loopback. The
//     application trusts a loopback peer (src/lib/request-peer.ts), and a plain
//     relay would hand that trust to every container.
//
// Not covered: rootless Docker, a daemon with its own `host-gateway-ip`, and a
// network with a bridge name of its own. `CINATRA_DEV_LISTEN=network` serves those.

import { lookup } from "node:dns/promises";
import { readFileSync, readdirSync, readlinkSync } from "node:fs";
import net from "node:net";

/** The one variable that opens the development server to the network. */
export const DEV_LISTEN_ENV_VAR = "CINATRA_DEV_LISTEN";

/** The one accepted value: listen on every network interface. */
export const DEV_LISTEN_NETWORK = "network";

/** The loopback address the development server listens on by default. */
export const LOOPBACK_ADDRESS = "127.0.0.1";

/** Makes the server process resolve `localhost` to 127.0.0.1 before ::1. */
export const IPV4_FIRST_NODE_OPTION = "--dns-result-order=ipv4first";

/** The value of one `next dev` option in any of the forms its parser accepts. */
function forwardedOption(args, short, long) {
  let value;
  args.forEach((arg, index) => {
    if (arg === short || arg === long) value = args[index + 1];
    else if (arg.startsWith(`${long}=`)) value = arg.slice(long.length + 1);
    else if (arg.startsWith(short) && !arg.startsWith("--")) value = arg.slice(short.length);
  });
  return value;
}

/**
 * Where the development server listens: `local` (the default), `network`, or
 * `stated` when the command line names a hostname itself.
 *
 * Throws on any other value of the variable, so a misspelled one is not read as
 * the default without a word.
 *
 * @param {{ processEnv?: Record<string, string | undefined>, envFileValues?: Array<string | undefined>, forwardedArgs?: string[] }} input
 * @returns {"local" | "network" | "stated"}
 */
export function resolveDevListen({ processEnv = {}, envFileValues = [], forwardedArgs = [] } = {}) {
  const value = [processEnv[DEV_LISTEN_ENV_VAR], ...envFileValues]
    .map((raw) => String(raw ?? "").trim())
    .find((raw) => raw !== "");
  if (value !== undefined && value !== DEV_LISTEN_NETWORK) {
    throw new Error(
      `${DEV_LISTEN_ENV_VAR}="${value}" is not an accepted value. ` +
        `Set it to ${DEV_LISTEN_NETWORK} to open the development server to the network, ` +
        "or leave it unset to listen on this computer only.",
    );
  }
  if (forwardedOption(forwardedArgs, "-H", "--hostname") !== undefined) return "stated";
  return value === undefined ? "local" : "network";
}

/** The port `next dev` will use: `-p`/`--port`, else PORT, else 3000. */
export function resolveDevPort({ processEnv = {}, forwardedArgs = [] } = {}) {
  return Number(forwardedOption(forwardedArgs, "-p", "--port") ?? (processEnv.PORT || 3000));
}

/**
 * The hostname handed to `next dev` in `local` mode: `localhost`, or the address
 * itself on a computer whose `localhost` is not 127.0.0.1.
 */
export async function localListenHostname(resolve = lookup) {
  try {
    const { address } = await resolve("localhost", { order: "ipv4first" });
    if (address === LOOPBACK_ADDRESS) return "localhost";
  } catch {
    // No `localhost` on this computer: the address needs no resolver.
  }
  return LOOPBACK_ADDRESS;
}

// ---------------------------------------------------------------------------
// The container road
// ---------------------------------------------------------------------------

const DOCKER_BRIDGE = /^(docker0|br-[0-9a-f]{12})$/;

const ipv4ToNumber = (address) =>
  address.split(".").reduce((number, octet) => number * 256 + Number(octet), 0);

/** /proc/net/route writes an address as the hexadecimal of its little-endian word. */
const routeWord = (hex) => Buffer.from(hex, "hex").readUInt32LE(0);

/** The subnets of this computer's Docker bridges, from the text of /proc/net/route. */
export function dockerBridgeSubnets(routeText) {
  return routeText
    .split("\n")
    .slice(1)
    .map((line) => line.trim().split(/\s+/))
    .filter((columns) => columns.length >= 8 && DOCKER_BRIDGE.test(columns[0]))
    .map((columns) => ({
      name: columns[0],
      network: routeWord(columns[1]),
      mask: routeWord(columns[7]),
    }))
    .filter(({ network, mask }) => network !== 0 && mask !== 0);
}

const inSubnet = (address, { network, mask }) =>
  net.isIPv4(address) && (ipv4ToNumber(address) & mask) >>> 0 === network;

/** Whether the peer address belongs to a Docker bridge of this computer. */
export function isDockerBridgePeer(address, routeText) {
  return dockerBridgeSubnets(routeText).some((subnet) => inSubnet(address ?? "", subnet));
}

/**
 * The computer's own address on `docker0`, which is what `host-gateway` means,
 * or undefined. Read from the routing files: `os.networkInterfaces()` leaves
 * `docker0` out as long as no container is on the default network, which is the
 * usual state of a compose stack.
 */
export function dockerHostGateway(routeText, fibTrieText) {
  const bridge = dockerBridgeSubnets(routeText).find(({ name }) => name === "docker0");
  if (!bridge) return undefined;
  const own = [...fibTrieText.matchAll(/\|-- (\d+\.\d+\.\d+\.\d+)\n\s+\/32 host LOCAL/g)];
  return own.map((match) => match[1]).find((address) => inSubnet(address, bridge));
}

const readRoutes = () => readFileSync("/proc/net/route", "utf8");

/** The address the container road needs on this computer, or undefined where it needs none. */
export function containerRoadAddress(platform = process.platform) {
  if (platform !== "linux") return undefined;
  try {
    return dockerHostGateway(readRoutes(), readFileSync("/proc/net/fib_trie", "utf8"));
  } catch {
    return undefined;
  }
}

/**
 * The socket that listens on `port` of 127.0.0.1, as its inode number, or
 * undefined. Reads the text of /proc/net/tcp (state 0A is LISTEN).
 */
export function loopbackListener(port, tcpText) {
  const local = `0100007F:${port.toString(16).toUpperCase().padStart(4, "0")}`;
  return tcpText
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .find((columns) => columns[1] === local && columns[3] === "0A")?.[9];
}

/** Whether the process `rootPid` or one of its descendants holds the socket. */
export function processTreeHoldsSocket(rootPid, inode) {
  const parents = new Map();
  for (const pid of readdirSync("/proc").filter((name) => /^\d+$/.test(name))) {
    try {
      // `pid (name) state ppid …`; the name may itself contain brackets.
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      parents.set(Number(pid), Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]));
    } catch {
      // The process ended while the list was read.
    }
  }
  const inTree = (pid) => {
    for (let at = pid; at; at = parents.get(at)) if (at === rootPid) return true;
    return false;
  };
  return [...parents.keys()].filter(inTree).some((pid) => {
    try {
      return readdirSync(`/proc/${pid}/fd`).some((fd) => {
        try {
          return readlinkSync(`/proc/${pid}/fd/${fd}`) === `socket:[${inode}]`;
        } catch {
          return false;
        }
      });
    } catch {
      return false;
    }
  });
}

/**
 * Keep the container road open exactly while the server started as `serverPid`
 * listens on `port` of 127.0.0.1. `report` gets `open` and `foreign` (another
 * program holds the port) once each, and `failed` with the error once.
 *
 * @param {{ address: string, port: number, serverPid: number, report?: (state: "open" | "foreign" | "failed", error?: NodeJS.ErrnoException) => void, isContainer?: (peer: string | undefined) => boolean, intervalMs?: number }} input
 * @returns {{ close: () => void }}
 */
export function keepContainerRoad({ address, port, serverPid, report = () => {}, isContainer, intervalMs = 1000 }) {
  let road;
  let opening = false;
  let closed = false;
  let judged = {}; // the last socket seen on the port, and whether it is the server's
  const reported = new Set();
  const say = (state, error) => {
    if (reported.has(state)) return;
    reported.add(state);
    report(state, error);
  };

  const look = () => {
    try {
      const inode = loopbackListener(port, readFileSync("/proc/net/tcp", "utf8"));
      // A yes holds for the life of the socket; a no is asked again, because a
      // process list read at a bad moment can miss the server.
      if (!judged.own || inode !== judged.inode) {
        judged = { inode, own: inode !== undefined && processTreeHoldsSocket(serverPid, inode) };
      }
    } catch {
      judged = {};
    }
    return judged;
  };

  const check = async () => {
    const { inode, own } = look();
    if (!own) {
      road?.close();
      road = undefined;
      if (inode !== undefined) say("foreign");
      return;
    }
    if (road || opening) return;
    opening = true;
    try {
      const opened = await openContainerRoad({ address, port, isContainer, serverListens: () => look().own });
      if (closed) opened.close();
      else {
        road = opened;
        say("open");
      }
    } catch (error) {
      say("failed", error);
    } finally {
      opening = false;
    }
  };

  const timer = setInterval(check, intervalMs);
  timer.unref();
  void check();
  return {
    close() {
      closed = true;
      clearInterval(timer);
      road?.close();
      road = undefined;
    },
  };
}

/** The answer to a question about a connection; an error is a no. */
const isYes = (question) => {
  try {
    return question() === true;
  } catch {
    return false;
  }
};

/**
 * Open the container road: `address:port` on the Docker bridge, carried to the
 * development server on 127.0.0.1. Resolves to the listening server.
 *
 * `serverListens` is asked when the connection to the port stands and before
 * anything passes, so a program that took the port a moment earlier gets no
 * byte. A question that cannot be answered (a routing or socket table that
 * cannot be read) closes that one connection.
 *
 * @param {{ address: string, port: number, targetPort?: number, isContainer?: (peer: string | undefined) => boolean, serverListens?: () => boolean }} input
 * @returns {Promise<net.Server>}
 */
export function openContainerRoad({
  address,
  port,
  targetPort = port,
  isContainer = (peer) => isDockerBridgePeer(peer, readRoutes()),
  serverListens = () => true,
}) {
  const server = net.createServer({ allowHalfOpen: true }, (inbound) => {
    inbound.on("error", () => inbound.destroy());
    if (!isYes(() => isContainer(inbound.remoteAddress))) {
      inbound.destroy();
      return;
    }
    const outbound = net.connect({
      host: LOOPBACK_ADDRESS,
      port: targetPort,
      // The source address keeps a container a non-loopback peer for the application.
      localAddress: address,
      allowHalfOpen: true,
    });
    outbound.on("error", () => outbound.destroy());
    inbound.on("close", () => outbound.destroy());
    outbound.on("close", () => inbound.destroy());
    outbound.on("connect", () => {
      if (isYes(serverListens)) inbound.pipe(outbound).pipe(inbound);
      else outbound.destroy();
    });
  });
  return new Promise((resolve, reject) => {
    // The handler stays: a later error of the listener must not end the launcher.
    server.on("error", reject);
    server.listen(port, address, () => resolve(server));
  });
}
