import "server-only";

// The connection of this instance to an account on the marketplace
// (marketplace#519): authorization code with PKCE, a request sent
// ahead, the issuer in the answer. Nothing here logs, and no result carries a
// code, a verifier or a key.

import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

import {
  compareAndSwapMetadataValueFromDatabase,
  readRawMetadataStringFromDatabase,
  writeMetadataValueIfAbsentToDatabase,
  writeMetadataValueIfGuardTokenHeldToDatabase,
} from "@/lib/database";
import { MARKETPLACE_CALLBACK_PATH } from "@cinatra-ai/errors";
import { ensureInstanceId } from "@/lib/instance-identity-store";
import { decryptSecret, encryptSecret } from "@/lib/instance-secrets";
import {
  activateConnection,
  endConnection,
  exchangeConnectionCode,
  marketplaceIssuer,
  readConnection,
  requestConnection,
  type MarketplaceAnswer,
  type MarketplaceConnectionDetails,
} from "@/lib/marketplace-connection-client";

/**
 * The connection, in a metadata row of its own. Writing the instance record
 * never touches it, and nothing here writes it into that record.
 */
const CONNECTION_KEY = "marketplace_connection";
const KEY_AAD = "marketplace.connection.key";
/** The one started request: a new start replaces it. */
const REQUEST_KEY = "marketplace_connection_request";
const REQUEST_AAD = "marketplace.connection.request";
const REQUEST_MS = 10 * 60_000;
/** Held by the one operation that changes the connection, in any server process. */
const LEASE_KEY = "marketplace_connection_lease";
/** Longer than an operation takes; a process that died frees it after this. */
const LEASE_MS = 2 * 60_000;

/** One key of a connection, encrypted, with the id the marketplace gave it. */
type ConnectionKey = { connectionId: string; keyCiphertext: string; keyIv: string; keyAlgo: "aes-256-gcm" };

type Connection = {
  active: (ConnectionKey & MarketplaceConnectionDetails) | null;
  /** Stored, not yet known to be activated. */
  pending: ConnectionKey | null;
  /** Keys that are no longer used and still have to be ended. */
  replaced: ConnectionKey[];
};

function readStored(): Connection | null {
  const raw = readRawMetadataStringFromDatabase(CONNECTION_KEY);
  return raw === null ? null : (JSON.parse(raw) as Connection | null);
}

class LeaseLost extends Error {}

type Lease = {
  /** Writes only while the lease is still this operation's own. */
  write: (key: string, value: unknown) => void;
  assertHeld: () => void;
};

const holderOf = (raw: string | null) =>
  raw === null ? null : (JSON.parse(raw) as { token?: string | null; until?: number } | null);

/**
 * Runs one changing operation at a time. `busy` answers at once when another
 * one runs, and when this one's lease ran out and was taken over.
 */
async function alone<T>(operation: (lease: Lease) => Promise<T>, busy: () => T): Promise<T> {
  const mine = { token: randomUUID(), until: Date.now() + LEASE_MS };
  if (!takeLease(mine)) return busy();
  try {
    return await operation({
      write: (key, value) => {
        if (!writeMetadataValueIfGuardTokenHeldToDatabase(key, value, LEASE_KEY, mine.token)) throw new LeaseLost();
      },
      assertHeld: () => {
        if (holderOf(readRawMetadataStringFromDatabase(LEASE_KEY))?.token !== mine.token) throw new LeaseLost();
      },
    });
  } catch (error) {
    if (error instanceof LeaseLost) return busy();
    throw error;
  } finally {
    try {
      compareAndSwapMetadataValueFromDatabase(LEASE_KEY, { token: null }, JSON.stringify(mine));
    } catch {
      // The lease runs out by itself.
    }
  }
}

function takeLease(mine: { token: string; until: number }): boolean {
  if (writeMetadataValueIfAbsentToDatabase(LEASE_KEY, mine)) return true;
  const raw = readRawMetadataStringFromDatabase(LEASE_KEY);
  if (raw === null || (holderOf(raw)?.until ?? 0) > Date.now()) return false;
  return compareAndSwapMetadataValueFromDatabase(LEASE_KEY, mine, raw);
}

/** The administrator and the session that start and finish a connection. */
export type ConnectingAdmin = { userId: string; sessionId: string };

type StartedRequest = ConnectingAdmin & {
  state: string;
  verifier: string;
  instanceId: string;
  expiresAt: number;
};

/** What the callback ends in. A fixed word, safe in an address. */
export type ConnectOutcome =
  | "connected"
  | "connected_old_not_ended"
  | "refused"
  | "no_request"
  | "other_session"
  | "expired"
  | "wrong_issuer"
  | "invalid_grant"
  | "try_again"
  | "unreachable"
  | "failed"
  | "not_stored"
  | "activation_pending"
  | "not_activated"
  | "staff_account"
  | "account_ended"
  | "busy";

/** This instance's own address, from its configuration and from no request. */
export function ownOrigin(): string {
  return new URL(process.env.BETTER_AUTH_URL?.trim() || "http://localhost:3000").origin;
}

const returnAddress = () => `${ownOrigin()}${MARKETPLACE_CALLBACK_PATH}`;

/** A staff account: the code with its own status. */
const isStaff = (answer: { status: number; code: string }) =>
  answer.code === "cinatra.staff_account" && answer.status === 403;

function failureWord(answer: { status: number; code: string }): "try_again" | "unreachable" | "failed" {
  if (answer.status === 429 || answer.status === 503) return "try_again";
  return answer.status === 0 || answer.code === "unreadable" ? "unreachable" : "failed";
}

type StartAnswer =
  | { ok: true; address: string }
  | { ok: false; reason: "not_set_up" | "try_again" | "unreachable" | "failed" | "busy" };

export const startMarketplaceConnection = (admin: ConnectingAdmin): Promise<StartAnswer> =>
  alone<StartAnswer>((lease) => startAlone(lease, admin), () => ({ ok: false, reason: "busy" }));

async function startAlone(lease: Lease, admin: ConnectingAdmin): Promise<StartAnswer> {
  const identity = await ensureInstanceId();
  if (!identity) return { ok: false, reason: "not_set_up" };
  const state = randomBytes(32).toString("base64url");
  const verifier = randomBytes(32).toString("base64url");
  const name = (identity.instanceDisplayName || identity.instanceNamespace).replace(/\p{C}|\p{Zl}|\p{Zp}/gu, "");
  const answer = await requestConnection({
    instance_id: identity.instanceId,
    instance_name: Array.from(name).slice(0, 190).join(""),
    namespace: `@${identity.instanceNamespace}`,
    return_address: returnAddress(),
    state,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
  });
  if (!answer.ok) return { ok: false, reason: failureWord(answer) };
  const started: StartedRequest = {
    ...admin,
    state,
    verifier,
    instanceId: identity.instanceId,
    expiresAt: Date.now() + REQUEST_MS,
  };
  lease.write(REQUEST_KEY, encryptSecret(JSON.stringify(started), REQUEST_AAD));
  return { ok: true, address: `${marketplaceIssuer()}/connect/?request=${answer.data}` };
}

function parseStarted(raw: string | null): StartedRequest | null {
  if (raw === null) return null;
  try {
    const stored = JSON.parse(raw) as { ciphertext: string; iv: string } | null;
    return stored?.ciphertext ? (JSON.parse(decryptSecret(stored, REQUEST_AAD)) as StartedRequest) : null;
  } catch {
    return null;
  }
}

function sameText(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

type CallbackAnswer = { state: string | null; code: string | null; issuer: string | null; error: string | null };

/** The browser is back from the marketplace. While busy, the request stays. */
export const completeMarketplaceConnection = (admin: ConnectingAdmin, answer: CallbackAnswer): Promise<ConnectOutcome> =>
  alone<ConnectOutcome>((lease) => completeAlone(lease, admin, answer), () => "busy");

async function completeAlone(lease: Lease, admin: ConnectingAdmin, answer: CallbackAnswer): Promise<ConnectOutcome> {
  const raw = readRawMetadataStringFromDatabase(REQUEST_KEY);
  const started = parseStarted(raw);
  // A wrong state leaves the started request as it is: a forged link ends nothing.
  if (raw === null || !started || !answer.state || !sameText(answer.state, started.state)) return "no_request";
  if (started.userId !== admin.userId || started.sessionId !== admin.sessionId) return "other_session";
  if (started.expiresAt <= Date.now()) return "expired";
  if (answer.error === null) {
    if (answer.issuer !== marketplaceIssuer()) return "wrong_issuer";
    if (!answer.code) return "failed";
  }
  // Taken before the exchange: a request is used once.
  lease.write(REQUEST_KEY, null);
  if (answer.error !== null || !answer.code) return "refused";

  const exchanged = await exchangeConnectionCode({
    code: answer.code,
    code_verifier: started.verifier,
    return_address: returnAddress(),
    instance_id: started.instanceId,
  });
  if (!exchanged.ok) return exchanged.code === "invalid_grant" && exchanged.status === 400 ? "invalid_grant" : failureWord(exchanged);

  if (!storePendingKey(lease, exchanged.data)) {
    // Not stored: never activated. The old connection stays as it is.
    await endConnection(exchanged.data.key);
    return "not_stored";
  }
  let outcome = await activatePendingKey(lease);
  // A lost answer is asked for once more; an activation gives the same answer twice.
  if (outcome === "activation_pending") outcome = await activatePendingKey(lease);
  return outcome ?? "failed";
}

function storePendingKey(lease: Lease, { connectionId, key }: { connectionId: string; key: string }): boolean {
  try {
    const sealed = encryptSecret(key, KEY_AAD);
    const current = readStored();
    lease.write(CONNECTION_KEY, {
      active: current?.active ?? null,
      pending: { connectionId, keyCiphertext: sealed.ciphertext, keyIv: sealed.iv, keyAlgo: "aes-256-gcm" },
      replaced: [...(current?.replaced ?? []), ...(current?.pending ? [current.pending] : [])],
    } satisfies Connection);
    return true;
  } catch {
    return false;
  }
}

function openKey(stored: ConnectionKey): string {
  return decryptSecret({ ciphertext: stored.keyCiphertext, iv: stored.keyIv }, KEY_AAD);
}

const onlyKey = ({ connectionId, keyCiphertext, keyIv, keyAlgo }: ConnectionKey): ConnectionKey => ({
  connectionId,
  keyCiphertext,
  keyIv,
  keyAlgo,
});

/** The answers that say a connection is over, each with its status. */
const OVER: Record<string, number> = {
  "cinatra.connection_ended": 401,
  "cinatra.connection_invalid": 401,
  "cinatra.account_ended": 403,
};

/** The connection is over on the marketplace, so its key may go. */
function isOver(answer: MarketplaceAnswer<unknown>): boolean {
  return answer.ok || OVER[answer.code] === answer.status;
}

async function tryEnd(stored: ConnectionKey): Promise<boolean> {
  try {
    return isOver(await endConnection(openKey(stored)));
  } catch {
    return false;
  }
}

/** Ends the keys that were replaced; true when none is left to end. */
async function endReplacedKeys(lease: Lease): Promise<boolean> {
  const record = readStored();
  if (!record?.replaced.length) return true;
  const left: ConnectionKey[] = [];
  for (const stored of record.replaced) {
    if (!(await tryEnd(stored))) left.push(stored);
  }
  if (left.length < record.replaced.length) lease.write(CONNECTION_KEY, { ...record, replaced: left });
  return left.length === 0;
}

/** Activates the stored key, if one waits. The new one then replaces the old. */
async function activatePendingKey(lease: Lease): Promise<ConnectOutcome | null> {
  // Also between two tries: after a takeover the row is another operation's.
  lease.assertHeld();
  const record = readStored();
  if (!record?.pending) return null;
  const { pending } = record;
  const answer = await activateConnection(openKey(pending));
  if (!answer.ok) {
    if (isStaff(answer)) {
      // Refused: it never waits for an activation again, ended or not.
      const ended = await tryEnd(pending);
      const replaced = ended ? record.replaced : [...record.replaced, pending];
      lease.write(CONNECTION_KEY, { ...record, pending: null, replaced });
      return "staff_account";
    }
    if (!isOver(answer)) return "activation_pending";
    lease.write(CONNECTION_KEY, { ...record, pending: null });
    return answer.code === "cinatra.account_ended" ? "account_ended" : "not_activated";
  }
  lease.write(CONNECTION_KEY, {
    active: { ...pending, ...answer.data },
    pending: null,
    replaced: [...record.replaced, ...(record.active ? [onlyKey(record.active)] : [])],
  } satisfies Connection);
  return (await endReplacedKeys(lease)) ? "connected" : "connected_old_not_ended";
}

export type MarketplaceConnectionStatus =
  | { status: "not_connected" | "activation_pending" }
  | { status: "connected" | "unreachable" | "staff_account"; connection: MarketplaceConnectionDetails };

const details = ({ accountName, vendorState, vendorNamespace, connectedAt }: MarketplaceConnectionDetails) => ({
  accountName,
  vendorState,
  vendorNamespace,
  connectedAt,
});

/** What one read of the row holds, without asking the marketplace. */
function statusOf(record: Connection | null): MarketplaceConnectionStatus {
  if (record?.active) return { status: "connected", connection: details(record.active) };
  return { status: record?.pending ? "activation_pending" : "not_connected" };
}

/**
 * Reads the connection as the marketplace has it now, and first finishes what
 * waits. Asking needs no lease; while another operation runs nothing is written.
 */
export async function refreshMarketplaceConnection(): Promise<MarketplaceConnectionStatus> {
  const before = readStored();
  if (before?.pending || before?.replaced.length) {
    await alone(
      async (lease) => {
        await activatePendingKey(lease);
        await endReplacedKeys(lease);
      },
      () => undefined,
    );
  }
  const record = readStored();
  if (!record?.active) return statusOf(record);
  const asked = record.active;
  const answer = await readConnection(openKey(asked));
  const over = !answer.ok && isOver(answer);
  if (answer.ok || over) {
    await alone(
      async (lease) => {
        const now = readStored();
        if (now?.active?.connectionId !== asked.connectionId) return;
        const active = answer.ok ? { ...onlyKey(now.active), ...answer.data } : null;
        lease.write(CONNECTION_KEY, { ...now, active });
      },
      () => undefined,
    );
  }
  const after = readStored();
  // Another connection meanwhile, or one that is over: the row says what is so.
  if (over || after?.active?.connectionId !== asked.connectionId) return statusOf(after);
  if (answer.ok) return { status: "connected", connection: details(answer.data) };
  // Not reached, or refused while the account is staff: the key stays.
  return { status: isStaff(answer) ? "staff_account" : "unreachable", connection: details(after.active) };
}

type EndAnswer = { ended: boolean; endedOnMarketplace: boolean; reason?: "busy" };

/**
 * Ends the connection and removes its keys. When the marketplace cannot be
 * reached the keys go all the same, and `endedOnMarketplace` says so.
 */
export const endMarketplaceConnection = (): Promise<EndAnswer> =>
  alone<EndAnswer>(endAlone, () => ({ ended: false, endedOnMarketplace: false, reason: "busy" }));

async function endAlone(lease: Lease): Promise<EndAnswer> {
  // A request still on its way must not connect again afterwards.
  lease.write(REQUEST_KEY, null);
  const record = readStored();
  let endedOnMarketplace = true;
  for (const stored of record ? [record.active, record.pending, ...record.replaced] : []) {
    if (stored && !(await tryEnd(stored))) endedOnMarketplace = false;
  }
  lease.write(CONNECTION_KEY, null);
  return { ended: true, endedOnMarketplace };
}
