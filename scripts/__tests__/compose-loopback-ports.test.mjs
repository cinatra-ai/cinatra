// Every port a compose file of this repository publishes names the loopback
// address (cinatra#6989).
//
// Docker publishes a port without an address on every network interface, and it
// does so ahead of an ordinary host firewall. The development services carry
// passwords that are in the same public files, so such a port is an open door on
// a computer that others can reach.

import { readFileSync } from "node:fs";
import { BlockList, isIP } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const COMPOSE_FILES = [
  "docker-compose.yml",
  "docker-compose.dev.yml",
  "docker-compose.exec.yml",
  "docker/wayflow/compose.clone.template.yml",
  "scripts/fixtures/widget-wordpress.compose.yml",
];

/**
 * Ports that are open to other computers on purpose: `<file> <service> <entry>`
 * to the reason. None today. Add one only when a container or another computer
 * cannot use any other road, and say which.
 */
const OPEN_ON_PURPOSE = {};

const LOOPBACK = new BlockList();
LOOPBACK.addSubnet("127.0.0.0", 8, "ipv4");
LOOPBACK.addAddress("::1", "ipv6");

/** Whether the text is a loopback address, by its value and not by its spelling. */
function isLoopback(text) {
  const address = String(text ?? "").replace(/^\[(.*)\]$/, "$1");
  const family = isIP(address);
  return family !== 0 && LOOPBACK.check(address, `ipv${family}`);
}

/** The address of a port entry: `host_ip`, or what stands before `HOST:CONTAINER`. */
function hostAddress(entry) {
  if (typeof entry === "object" && entry !== null) return entry.host_ip;
  // The colon in `${NAME:-default}` separates nothing. A variable is no known address.
  return String(entry).replace(/\$\{[^}]*\}/g, "$").split(":").slice(0, -2).join(":");
}

/** The entries of a compose document that are published beyond the loopback address. */
function openPorts(text, file) {
  // `!reset` and `!override` are Compose tags the parser does not know.
  const document = parse(text, { logLevel: "error", merge: true });
  return Object.entries(document.services ?? {}).flatMap(([service, definition]) =>
    (definition?.ports ?? [])
      .filter((entry) => !isLoopback(hostAddress(entry)))
      .map((entry) => `${file} ${service} ${typeof entry === "object" ? JSON.stringify(entry) : entry}`),
  );
}

const openPortsOf = (file) => openPorts(readFileSync(path.join(REPO_ROOT, file), "utf8"), file);

describe("published ports of the compose files", () => {
  // red-first-pin: docker-compose.dev.yml publishes no port beyond this computer
  // red-first-pin: docker-compose.exec.yml publishes no port beyond this computer
  // red-first-pin: scripts/fixtures/widget-wordpress.compose.yml publishes no port beyond this computer
  it.each(COMPOSE_FILES)("%s publishes no port beyond this computer", (file) => {
    const unexplained = openPortsOf(file).filter((entry) => !Object.hasOwn(OPEN_ON_PURPOSE, entry));
    expect(unexplained, 'write each as "127.0.0.1:<host port>:<container port>"').toEqual([]);
  });

  // red-first-pin: every exception still names a published port and says why
  it("every exception still names a published port and says why", () => {
    const published = COMPOSE_FILES.flatMap(openPortsOf);
    for (const [entry, reason] of Object.entries(OPEN_ON_PURPOSE)) {
      expect(published).toContain(entry);
      expect(reason.trim()).not.toBe("");
    }
  });

  // red-first-pin: sees an open port in every form Compose accepts
  it("sees an open port in every form Compose accepts", () => {
    const ports = [
      "8080:80",
      "80",
      80,
      "0.0.0.0:8080:80",
      "[::]:8080:80",
      "127:80",
      "1270:80",
      "192.0.2.127:8080:80",
      "[::11]:8080:80",
      "[1:0:0:0:0:0:0:1]:8080:80",
      "localhost.example:8080:80",
      "${BIND:-127.0.0.1}:8080:80",
      { target: 80, published: 8080 },
      { target: 80, published: 8080, host_ip: "0.0.0.0" },
      { target: 80, published: 8080, host_ip: "::" },
      { target: 80, published: 8080, host_ip: "192.0.2.127" },
    ];
    expect(openPorts(JSON.stringify({ services: { s: { ports } } }), "f")).toHaveLength(ports.length);
  });

  // red-first-pin: accepts every loopback address in both notations, also with a variable host port
  it("accepts every loopback address in both notations, also with a variable host port", () => {
    const ports = [
      "127.0.0.1:8080:80",
      "127.0.0.1:${P:-8080}:80",
      "127.0.0.2:8080:80",
      "127.255.0.9::80",
      "[::1]:8080:80",
      "::1:8080:80",
      "[0:0:0:0:0:0:0:1]:8080:80",
      "0:0:0:0:0:0:0:1:8080:80",
      "[0000::0001]:${P:-8080}:80/tcp",
      { target: 80, host_ip: "127.0.0.1" },
      { target: 80, host_ip: "127.0.0.2" },
      { target: 80, host_ip: "::1" },
      { target: 80, host_ip: "[::1]" },
      { target: 80, host_ip: "0:0:0:0:0:0:0:1" },
    ];
    expect(openPorts(JSON.stringify({ services: { s: { ports } } }), "f")).toEqual([]);
  });
});
