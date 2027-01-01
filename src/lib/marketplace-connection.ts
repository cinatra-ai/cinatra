import "server-only";

// The connection of this instance to an account on the marketplace
// (marketplace#519): authorization code with PKCE, a request sent
// ahead, the issuer in the answer. Nothing here logs, and no result carries a
// code, a verifier or a key.
//
// The rule of every operation that writes:
//   1. Whoever changes something, here or on the marketplace, holds the lease at
//      that moment: a write is bound to it, and it is asked before each call.
//   2. Success is answered only from the operation's last token-bound write.
//   3. A refused or replaced key is first moved to the keys to be ended and only
//      then ended; nothing ever activates a key on that list.
//   4. A key is opened only for the marketplace that issued it.
// Limits: a process that stalls inside one call for longer than the lease can
// still change what another has taken over; the connection then shown may no
// longer work, and the person connects again. A database that refuses a write
// leaves the row as it was before that write; a refused key then still waits,
// and a later activation asks the marketplace again, which refuses it while the
// account is staff.
// An operation asks the marketplace once for each step; what fails stays and the
// next operation tries it.
// GET answers only what this instance has stored after its last operation and
// never asks the marketplace; whether the connection still works there (ended,
// refused for a staff account, unreachable) only a refresh says, and of these
// answers it stores only that a connection has ended.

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
 * does not touch it, and it is not written into that record. A start adds the
 * identity fields the record still lacks (the instance id and the attach secret,
 * `ensureInstanceId`) and writes nothing else there.
 */
const CONNECTION_KEY = "marketplace_connection";
/** With the issuer in it, a key is opened only for the marketplace that issued it. */
const keyContext = () => `marketplace.connection.key ${marketplaceIssuer()}`;
/** The one started request: a new start replaces it. */
const REQUEST_KEY = "marketplace_connection_request";
const REQUEST_AAD = "marketplace.connection.request";
const REQUEST_MS = 10 * 60_000;
/** Held by the one operation that writes, in any server process. */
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
 * Runs one writing operation at a time. `busy` answers at once when another one
 * runs, and when this one's lease ran out and was taken over before a write.
 */
async function alone<T>(operation: (lease: Lease) => Promise<T>, busy: () => T): Promise<T> {
  const mine = { token: randomUUID(), until: Date.now() + LEASE_MS };
  if (!takeLease(mine)) return busy();
  const lease: Lease = {
    write: (key, value) => {
      if (!writeMetadataValueIfGuardTokenHeldToDatabase(key, value, LEASE_KEY, mine.token)) throw new LeaseLost();
    },
    assertHeld: () => {
      if (holderOf(readRawMetadataStringFromDatabase(LEASE_KEY))?.token !== mine.token) throw new LeaseLost();
    },
  };
  try {
    const answer = await operation(lease);
    // Also an answer that wrote nothing at its end is given only while the lease
    // is held.
    lease.assertHeld();
    return answer;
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
  const answer = await ask(lease, () => requestConnection({
    instance_id: identity.instanceId,
    instance_name: Array.from(name).slice(0, 190).join(""),
    namespace: `@${identity.instanceNamespace}`,
    return_address: returnAddress(),
    state,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
  }));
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

  const { code } = answer;
  const exchanged = await ask(lease, () => exchangeConnectionCode({
    code,
    code_verifier: started.verifier,
    return_address: returnAddress(),
    instance_id: started.instanceId,
  }));
  if (!exchanged.ok) return exchanged.code === "invalid_grant" && exchanged.status === 400 ? "invalid_grant" : failureWord(exchanged);

  if (!storePendingKey(lease, exchanged.data)) {
    // Not stored: never activated. The old connection stays as it is. A key that
    // is not stored cannot be listed, so its one try to end it is here.
    await ask(lease, () => endConnection(exchanged.data.key));
    return "not_stored";
  }
  const outcome = await activatePendingKey(lease);
  // Also what this key displaced when it did not take over.
  await endListedKeys(lease);
  if (outcome === "connected" && "oldNotEnded" in statusOf(readStored())) return "connected_old_not_ended";
  return outcome ?? "failed";
}

function storePendingKey(lease: Lease, { connectionId, key }: { connectionId: string; key: string }): boolean {
  try {
    const sealed = encryptSecret(key, keyContext());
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
  return decryptSecret({ ciphertext: stored.keyCiphertext, iv: stored.keyIv }, keyContext());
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

/**
 * The one door to the marketplace: every call of an operation goes through
 * here. The lease is asked first; when it is lost the operation ends as busy.
 */
async function ask<T>(lease: Lease, call: () => Promise<T>): Promise<T> {
  lease.assertHeld();
  return call();
}

async function tryEnd(lease: Lease, stored: ConnectionKey): Promise<boolean> {
  let key: string;
  try {
    key = openKey(stored);
  } catch {
    return false;
  }
  return isOver(await ask(lease, () => endConnection(key)));
}

/**
 * The one place that ends a listed key, at the end of an operation: one try for
 * each. Gives how many could not be ended; those stay listed.
 */
async function endListedKeys(lease: Lease): Promise<number> {
  const record = readStored();
  if (!record?.replaced.length) return 0;
  const left: ConnectionKey[] = [];
  for (const stored of record.replaced) {
    if (!(await tryEnd(lease, stored))) left.push(stored);
  }
  if (left.length < record.replaced.length) lease.write(CONNECTION_KEY, { ...record, replaced: left });
  return left.length;
}

/** Activates the stored key, if one waits. The new one then replaces the old. */
async function activatePendingKey(lease: Lease): Promise<ConnectOutcome | null> {
  const record = readStored();
  if (!record?.pending) return null;
  const { pending } = record;
  const answer = await ask(lease, () => activateConnection(openKey(pending)));
  if (!answer.ok) {
    if (isStaff(answer)) {
      // Refused: written down as one to be ended, so it never waits again.
      lease.write(CONNECTION_KEY, { ...record, pending: null, replaced: [...record.replaced, pending] });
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
  return "connected";
}

/** The stored state; a refresh may add what the marketplace just said. */
export type MarketplaceConnectionStatus = (
  | { status: "not_connected" | "activation_pending" }
  | { status: "connected" | "unreachable" | "staff_account"; connection: MarketplaceConnectionDetails }
) & {
  /** A replaced or refused key is still to be ended. */
  oldNotEnded?: true;
  /** A key is still waiting to be activated; a refresh may switch to its account. */
  activationPending?: true;
};

const details = ({ accountName, vendorState, vendorNamespace, connectedAt }: MarketplaceConnectionDetails) => ({
  accountName,
  vendorState,
  vendorNamespace,
  connectedAt,
});

/**
 * The one answer about a row, with everything it still has open.
 * GET answers only what this instance has stored after its last operation and
 * never asks the marketplace; whether the connection still works there (ended,
 * refused for a staff account, unreachable) only a refresh says, and of these
 * answers it stores only that a connection has ended.
 */
function statusOf(
  record: Connection | null,
  status: "connected" | "unreachable" | "staff_account" = "connected",
): MarketplaceConnectionStatus {
  const open: Pick<MarketplaceConnectionStatus, "oldNotEnded" | "activationPending"> = {
    ...(record?.replaced.length ? { oldNotEnded: true } : {}),
    ...(record?.pending ? { activationPending: true } : {}),
  };
  if (!record?.active) return { status: record?.pending ? "activation_pending" : "not_connected", ...open };
  return { status, connection: details(record.active), ...open };
}

/** The stored connection. Only reads: no lease, no write, no call to the marketplace. */
export const readMarketplaceConnection = (): MarketplaceConnectionStatus => statusOf(readStored());

/** There is a connection, or it cannot be told that there is none, and it cannot be used. */
export class MarketplaceConnectionUnusableError extends Error {
  constructor(cause: unknown) {
    super("The marketplace connection of this instance cannot be used.", { cause });
    this.name = "MarketplaceConnectionUnusableError";
  }
}

/**
 * The login under which this instance submits an extension and lists its
 * submissions, and the one place that decides it: the key of the connection, or
 * `without()`, the caller's other login, when nothing is connected. A
 * connection that is not activated or cannot be read or opened throws and never
 * falls back. A key the marketplace no longer takes is sent all the same, and
 * the call fails there.
 */
export function submissionLogin<T>(without: () => T): string | T {
  let key: string | null = null;
  try {
    const record = readStored();
    if (record?.active) key = openKey(record.active);
    else if (record?.pending) throw new Error("not activated");
  } catch (error) {
    throw new MarketplaceConnectionUnusableError(error);
  }
  return key ?? without();
}

/**
 * Finishes what waits and reads the connection as the marketplace has it now.
 */
export const refreshMarketplaceConnection = (): Promise<MarketplaceConnectionStatus | { reason: "busy" }> =>
  alone<MarketplaceConnectionStatus | { reason: "busy" }>(refreshAlone, () => ({ reason: "busy" }));

async function refreshAlone(lease: Lease): Promise<MarketplaceConnectionStatus> {
  await activatePendingKey(lease);
  const status = await readActive(lease);
  await endListedKeys(lease);
  return statusOf(readStored(), status);
}

/** Takes what the marketplace now says about the active connection into the row. */
async function readActive(lease: Lease): Promise<"connected" | "unreachable" | "staff_account"> {
  const record = readStored();
  if (!record?.active) return "connected";
  const { active } = record;
  const answer = await ask(lease, () => readConnection(openKey(active)));
  if (!answer.ok && !isOver(answer)) {
    // Not reached, or refused while the account is staff: the key stays.
    return isStaff(answer) ? "staff_account" : "unreachable";
  }
  lease.write(CONNECTION_KEY, { ...record, active: answer.ok ? { ...onlyKey(record.active), ...answer.data } : null });
  return "connected";
}

type EndAnswer = { ended: boolean; endedOnMarketplace: boolean; reason?: "busy" };

/**
 * Ends the connection and removes its keys. When the marketplace cannot be
 * reached, or a key was issued by a marketplace at another address, the keys go
 * all the same and `endedOnMarketplace` says so: such a key has to be ended on
 * its marketplace by hand.
 */
export const endMarketplaceConnection = (): Promise<EndAnswer> =>
  alone<EndAnswer>(endAlone, () => ({ ended: false, endedOnMarketplace: false, reason: "busy" }));

async function endAlone(lease: Lease): Promise<EndAnswer> {
  // A request still on its way must not connect again afterwards.
  lease.write(REQUEST_KEY, null);
  const record = readStored();
  const keys = record ? [record.active, record.pending, ...record.replaced].filter((stored) => stored !== null) : [];
  // Written down first: from here no key of it is used or activated again.
  if (keys.length > 0) lease.write(CONNECTION_KEY, { active: null, pending: null, replaced: keys.map(onlyKey) });
  const left = await endListedKeys(lease);
  lease.write(CONNECTION_KEY, null);
  return { ended: true, endedOnMarketplace: left === 0 };
}
