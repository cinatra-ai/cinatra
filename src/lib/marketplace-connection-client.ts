import "server-only";

// The five routes by which this instance connects to an account on the
// marketplace (marketplace#519). Secrets travel in the body or in
// the Authorization header only, no redirect is followed, and no answer passes
// on anything that was sent or received but the status and the marketplace's code.

import { resolveMarketplaceBaseUrl } from "@cinatra-ai/marketplace-mcp-client/http-client";


const TIMEOUT_MS = 15_000;
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const KEY_FORM = new RegExp(`^cmk_(${UUID})_[0-9a-f]{64}$`);
/** A key carries the identifier of its connection. */
const connectionOf = (key: string): string | undefined => KEY_FORM.exec(key)?.[1];
const VENDOR_STATES = ["none", "applied", "approved", "suspended", "rejected"] as const;

export type MarketplaceAnswer<T> =
  | { ok: true; data: T }
  /** status 0: no answer came. */
  | { ok: false; status: number; code: string };

/**
 * The issuer of the answer, the base of every address on the marketplace and
 * part of what a stored key is bound to, in one normalised form: scheme and host
 * as a URL writes them, the path kept, no slash at the end.
 */
export function marketplaceIssuer(): string {
  const { origin, pathname } = new URL(resolveMarketplaceBaseUrl());
  return `${origin}${pathname.replace(/\/+$/, "")}`;
}

async function call<T>(
  method: "GET" | "POST" | "DELETE",
  path: string,
  options: { key?: string; body?: Record<string, string> },
  read: (body: Record<string, unknown>) => T | null,
): Promise<MarketplaceAnswer<T>> {
  let response: Response;
  let body: Record<string, unknown> | null = null;
  try {
    response = await fetch(`${marketplaceIssuer()}/wp-json/cinatra/v1${path}`, {
      method,
      headers: {
        Accept: "application/json",
        ...(options.body ? { "Content-Type": "application/json" } : {}),
        ...(options.key ? { Authorization: `Bearer ${options.key}` } : {}),
      },
      body: options.body ? JSON.stringify(options.body) : undefined,
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    return { ok: false, status: 0, code: "unreachable" };
  }
  try {
    const parsed: unknown = await response.json();
    if (parsed && typeof parsed === "object") body = parsed as Record<string, unknown>;
  } catch {
    // answered below as unreadable
  }
  const { status } = response;
  // The one check of whose connection an answer is about, for every call made
  // with a key: one that names another is unreadable, whatever else it says. The
  // routes name it in the view; a refusal or an end names none today.
  const named = [body?.connection_id, (body?.data as { connection_id?: unknown } | undefined)?.connection_id];
  if (options.key && named.some((id) => id !== undefined && id !== connectionOf(options.key!))) {
    return { ok: false, status, code: "unreadable" };
  }
  if (response.ok) {
    const data = body ? read(body) : null;
    return data === null ? { ok: false, status, code: "unreadable" } : { ok: true, data };
  }
  const code = body?.code;
  return {
    ok: false,
    status,
    code: typeof code === "string" && /^[a-z0-9_.]{1,64}$/.test(code) ? code : "unreadable",
  };
}

/** What the marketplace tells about an active connection. */
export type MarketplaceConnectionDetails = {
  accountName: string;
  vendorState: "none" | "applied" | "approved" | "suspended" | "rejected";
  vendorNamespace: string | null;
  connectedAt: string;
};

function readView(body: Record<string, unknown>): MarketplaceConnectionDetails | null {
  const { account_name: accountName, vendor_state: state, vendor_namespace: namespace, connected_at: connectedAt } = body;
  const vendorState = VENDOR_STATES.find((known) => known === state);
  if (
    typeof body.connection_id !== "string" ||
    typeof accountName !== "string" ||
    !vendorState ||
    (namespace !== null && typeof namespace !== "string") ||
    typeof connectedAt !== "string"
  ) {
    return null;
  }
  return { accountName, vendorState, vendorNamespace: namespace, connectedAt };
}

export function requestConnection(input: {
  instance_id: string;
  instance_name: string;
  namespace: string;
  return_address: string;
  state: string;
  code_challenge: string;
}) {
  return call("POST", "/connection-requests", { body: input }, (body) =>
    typeof body.request === "string" && /^[A-Za-z0-9_-]{43}$/.test(body.request) ? body.request : null,
  );
}

export function exchangeConnectionCode(input: {
  code: string;
  code_verifier: string;
  return_address: string;
  instance_id: string;
}) {
  return call("POST", "/connection-token", { body: input }, (body) => {
    const { connection_id: connectionId, key } = body;
    if (typeof connectionId !== "string" || typeof key !== "string") return null;
    return connectionOf(key) === connectionId ? { connectionId, key } : null;
  });
}

export function activateConnection(key: string) {
  return call("POST", "/connection/activate", { key }, readView);
}

export function readConnection(key: string) {
  return call("GET", "/connection", { key }, readView);
}

export function endConnection(key: string) {
  return call("DELETE", "/connection", { key }, (body) => (body.ended === true ? true : null));
}
