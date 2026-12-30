import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { readConnectorConfigFromDatabase } from "@/lib/database";

type McpLoggingSettings = {
  serverLoggingEnabled?: boolean;
  clientLoggingEnabled?: boolean;
};

const MCP_LOGGING_CONNECTOR_ID = "mcp_logging";

export const MCP_SERVER_LOG_DIRECTORY = path.join(process.cwd(), "data", "logs", "mcp-server");
export const MCP_CLIENT_LOG_DIRECTORY = path.join(process.cwd(), "data", "logs", "mcp-client");

declare global {
  var __cinatraMcpLogDeduplicationCache: Map<string, string> | undefined;
}

function readSettings() {
  return readConnectorConfigFromDatabase<McpLoggingSettings>(MCP_LOGGING_CONNECTOR_ID, {});
}

function sanitizeLogLabel(value: string) {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 80) || "mcp"
  );
}

function buildLogTimestamp() {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

function getMcpLogDeduplicationCache() {
  if (!globalThis.__cinatraMcpLogDeduplicationCache) {
    globalThis.__cinatraMcpLogDeduplicationCache = new Map<string, string>();
  }

  return globalThis.__cinatraMcpLogDeduplicationCache;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function normalizeJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => normalizeJsonValue(entry));
  }

  if (!isPlainObject(value)) {
    return value;
  }

  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, normalizeJsonValue(value[key])]),
  );
}

function stableStringify(value: unknown) {
  return JSON.stringify(normalizeJsonValue(value));
}

function isStatusLabel(label: string) {
  return label.endsWith(".status") || sanitizeLogLabel(label).endsWith("-status");
}

function buildStatusLogFingerprint(input: {
  kind: "request" | "response" | "event";
  body: unknown;
}) {
  if (input.kind === "request") {
    return null;
  }

  if (!isPlainObject(input.body)) {
    return stableStringify(input.body);
  }

  if (input.kind === "response") {
    return stableStringify({
      primitiveName: input.body.primitiveName ?? null,
      mode: input.body.mode ?? null,
      ok: input.body.ok ?? null,
      output: input.body.output ?? null,
      error: input.body.error ?? null,
    });
  }

  if (input.body.status === "started") {
    return null;
  }

  return stableStringify({
    scope: input.body.scope ?? null,
    primitiveName: input.body.primitiveName ?? null,
    mode: input.body.mode ?? null,
    status: input.body.status ?? null,
    output: input.body.output ?? null,
    error: input.body.error ?? null,
  });
}

function shouldWriteMcpLogFile(input: {
  directory: string;
  label: string;
  kind: "request" | "response" | "event";
  body: unknown;
}) {
  if (!isStatusLabel(input.label)) {
    return true;
  }

  const fingerprint = buildStatusLogFingerprint({
    kind: input.kind,
    body: input.body,
  });

  if (!fingerprint) {
    return false;
  }

  const cache = getMcpLogDeduplicationCache();
  const cacheKey = `${input.directory}:${input.kind}:${sanitizeLogLabel(input.label)}`;
  if (cache.get(cacheKey) === fingerprint) {
    return false;
  }

  cache.set(cacheKey, fingerprint);
  return true;
}

export function getMcpLoggingSettings() {
  const settings = readSettings();
  return {
    serverEnabled: settings.serverLoggingEnabled === true,
    clientEnabled: settings.clientLoggingEnabled === true,
    serverDirectory: MCP_SERVER_LOG_DIRECTORY,
    clientDirectory: MCP_CLIENT_LOG_DIRECTORY,
  };
}

/** Saves the logs that are given, in one write. A log that is left out keeps its stored setting. */
export async function saveMcpLoggingSettings(input: { serverEnabled?: boolean; clientEnabled?: boolean }) {
  const { updateConnectorConfigInDatabase } = await import("@/lib/connector-config-update");
  updateConnectorConfigInDatabase(MCP_LOGGING_CONNECTOR_ID, (stored) => ({
    ...stored,
    ...(input.serverEnabled === undefined ? {} : { serverLoggingEnabled: input.serverEnabled }),
    ...(input.clientEnabled === undefined ? {} : { clientLoggingEnabled: input.clientEnabled }),
  }));
}

export function isMcpServerLoggingEnabled() {
  return readSettings().serverLoggingEnabled === true;
}

export function isMcpClientLoggingEnabled() {
  return readSettings().clientLoggingEnabled === true;
}

async function writeMcpLogFile(input: {
  directory: string;
  enabled: boolean;
  label: string;
  kind: "request" | "response" | "event";
  body: unknown;
}) {
  if (!input.enabled) {
    return;
  }

  if (
    !shouldWriteMcpLogFile({
      directory: input.directory,
      label: input.label,
      kind: input.kind,
      body: input.body,
    })
  ) {
    return;
  }

  await mkdir(input.directory, { recursive: true });
  const filename = `${buildLogTimestamp()}__${sanitizeLogLabel(input.label)}__${input.kind}.json`;
  // Redact auth-bearing headers (including the short-lived chat-delegated OBO
  // token relayed by OpenAI). Without this, an enabled MCP server log would
  // persist a replayable bearer to disk.
  await writeFile(
    path.join(input.directory, filename),
    JSON.stringify(redactMcpLogValue(input.body), null, 2),
    "utf8",
  );
}

const SENSITIVE_HEADER_NAMES = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "x-cinatra-a2a-token",
  "x-cinatra-bridge-token",
  // The development admin bypass's per-boot local credential. It is written
  // 0600 so that only this operating-system user can read it; logging it
  // verbatim would copy it into a world-of-the-log-directory file and undo
  // that, handing anyone who can read the logs the local admin bypass.
  "x-cinatra-dev-local-token",
]);

/**
 * Names of tool inputs whose value is the caller's own and stays out of a log,
 * written without separators: `idempotencyKey`, `idempotency_key` and
 * `Idempotency-Key` are one name. A tool that stores only a digest of its key
 * must not have the key itself in a file here.
 */
const PRIVATE_INPUT_NAMES = new Set(["idempotencykey"]);

function isRedactedName(name: string): boolean {
  const lower = name.toLowerCase();
  return SENSITIVE_HEADER_NAMES.has(lower) || PRIVATE_INPUT_NAMES.has(lower.replace(/[-_]/g, ""));
}

/**
 * Replace every auth-bearing header value, and every private tool input, with a
 * placeholder, at any depth.
 * Exported so the redaction set is pinned by a test rather than by reading:
 * a credential added to the product and forgotten here is a secret written to
 * a log file in plain text.
 */
export function redactMcpLogValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactMcpLogValue);
  if (!isPlainObject(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [
      key,
      isRedactedName(key)
        ? "[REDACTED]"
        : redactMcpLogValue(entry),
    ]),
  );
}

export async function writeMcpServerLogFile(input: {
  label: string;
  kind: "request" | "response" | "event";
  body: unknown;
}) {
  return writeMcpLogFile({
    directory: MCP_SERVER_LOG_DIRECTORY,
    enabled: isMcpServerLoggingEnabled(),
    ...input,
  });
}

export async function writeMcpClientLogFile(input: {
  label: string;
  kind: "request" | "response" | "event";
  body: unknown;
}) {
  return writeMcpLogFile({
    directory: MCP_CLIENT_LOG_DIRECTORY,
    enabled: isMcpClientLoggingEnabled(),
    ...input,
  });
}
