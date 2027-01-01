import "server-only";

// The connection of this instance to an account on the marketplace
// (marketplace#519): authorization code with PKCE, a request sent
// ahead, the issuer in the answer. Nothing here logs, and no result carries a
// code, a verifier or a key.

import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

import {
  compareAndSwapMetadataValueFromDatabase,
  readRawMetadataStringFromDatabase,
  writeMetadataValueToDatabase,
} from "@/lib/database";
import { MARKETPLACE_CALLBACK_PATH } from "@cinatra-ai/errors";
import {
  ensureInstanceId,
  MARKETPLACE_CONNECTION_KEY_AAD,
  readMarketplaceConnection,
  updateMarketplaceConnection,
  type MarketplaceConnection,
  type MarketplaceConnectionDetails,
  type MarketplaceConnectionKey,
} from "@/lib/instance-identity-store";
import { decryptSecret, encryptSecret } from "@/lib/instance-secrets";
import {
  activateConnection,
  endConnection,
  exchangeConnectionCode,
  marketplaceIssuer,
  readConnection,
  requestConnection,
  type MarketplaceAnswer,
} from "@/lib/marketplace-connection-client";

/** The one started request: a new start replaces it. */
const REQUEST_KEY = "marketplace_connection_request";
const REQUEST_AAD = "marketplace.connection.request";
const REQUEST_MS = 10 * 60_000;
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
  | "account_ended";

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

export async function startMarketplaceConnection(
  admin: ConnectingAdmin,
): Promise<{ ok: true; address: string } | { ok: false; reason: "not_set_up" | "try_again" | "unreachable" | "failed" }> {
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
  writeMetadataValueToDatabase(REQUEST_KEY, encryptSecret(JSON.stringify(started), REQUEST_AAD));
  // After the request, so that a key of an earlier one can no longer be stored.
  // The record holds a connection from here on, empty at first.
  markChanged({ active: null, pending: null, replaced: [] });
  return { ok: true, address: `${marketplaceIssuer()}/connect/?request=${answer.data}` };
}

/**
 * Changes the record, so that a write derived from an earlier read of it fails.
 * Every other write keeps the mark: a record never returns to earlier bytes.
 */
function markChanged(ifNone?: MarketplaceConnection): string {
  const changed = randomUUID();
  updateMarketplaceConnection((current) => {
    const connection = current ?? ifNone;
    return connection ? { ...connection, changed } : undefined;
  });
  return changed;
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

/** The browser is back from the marketplace. */
export async function completeMarketplaceConnection(
  admin: ConnectingAdmin,
  answer: { state: string | null; code: string | null; issuer: string | null; error: string | null },
): Promise<ConnectOutcome> {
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
  // Taken in one guarded step before the exchange: of two callbacks one goes on.
  // The mark is this callback's own: an end or a new start takes it away.
  const taken = { taken: randomBytes(16).toString("base64url") };
  if (!compareAndSwapMetadataValueFromDatabase(REQUEST_KEY, taken, raw)) return "no_request";
  if (answer.error !== null || !answer.code) return "refused";

  const exchanged = await exchangeConnectionCode({
    code: answer.code,
    code_verifier: started.verifier,
    return_address: returnAddress(),
    instance_id: started.instanceId,
  });
  if (!exchanged.ok) return exchanged.code === "invalid_grant" && exchanged.status === 400 ? "invalid_grant" : failureWord(exchanged);

  if (!storePendingKey(exchanged.data, JSON.stringify(taken))) {
    // Not stored: never activated. The old connection stays as it is.
    await endConnection(exchanged.data.key);
    return "not_stored";
  }
  let outcome = await activatePendingKey();
  // A lost answer is asked for once more; an activation gives the same answer twice.
  if (outcome === "activation_pending") outcome = await activatePendingKey();
  if (outcome) return outcome;
  // Nothing waited any more: a read that ran at the same time activated it.
  return readMarketplaceConnection()?.active?.connectionId === exchanged.data.connectionId ? "connected" : "not_activated";
}

function storePendingKey({ connectionId, key }: { connectionId: string; key: string }, mark: string): boolean {
  try {
    const sealed = encryptSecret(key, MARKETPLACE_CONNECTION_KEY_AAD);
    const pending: MarketplaceConnectionKey = {
      connectionId,
      keyCiphertext: sealed.ciphertext,
      keyIv: sealed.iv,
      keyAlgo: "aes-256-gcm",
    };
    return (
      updateMarketplaceConnection((current) => {
        // Ended or started again while the code was exchanged: nothing is stored.
        // Asked here, so that a write that lost to an end asks again.
        if (!current || readRawMetadataStringFromDatabase(REQUEST_KEY) !== mark) return undefined;
        return {
          ...current,
          pending,
          replaced: [...current.replaced, ...(current.pending ? [current.pending] : [])],
        };
      }) === "swapped"
    );
  } catch {
    return false;
  }
}

function openKey(stored: MarketplaceConnectionKey): string {
  return decryptSecret({ ciphertext: stored.keyCiphertext, iv: stored.keyIv }, MARKETPLACE_CONNECTION_KEY_AAD);
}

const onlyKey = ({ connectionId, keyCiphertext, keyIv, keyAlgo }: MarketplaceConnectionKey): MarketplaceConnectionKey => ({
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

async function tryEnd(stored: MarketplaceConnectionKey): Promise<boolean> {
  try {
    return isOver(await endConnection(openKey(stored)));
  } catch {
    return false;
  }
}

/**
 * Takes these connections out of the record. An empty record stays, for a
 * request that is still on its way. An end, which passes its mark, writes
 * `null` instead unless something was started after it.
 */
function removeKeys(ids: ReadonlySet<string>, endMark?: string): boolean {
  const keep = <T extends MarketplaceConnectionKey>(stored: T | null): T | null =>
    stored && !ids.has(stored.connectionId) ? stored : null;
  const outcome = updateMarketplaceConnection((current) => {
    if (!current) return undefined;
    const next: MarketplaceConnection = {
      ...current,
      active: keep(current.active),
      pending: keep(current.pending),
      replaced: current.replaced.filter((stored) => !ids.has(stored.connectionId)),
    };
    const empty = !next.active && !next.pending && next.replaced.length === 0;
    return empty && endMark !== undefined && current.changed === endMark ? null : next;
  });
  return outcome === "swapped" || outcome === "aborted";
}

/** Ends the keys that were replaced; true when none is left to end. */
async function endReplacedKeys(): Promise<boolean> {
  const replaced = readMarketplaceConnection()?.replaced ?? [];
  const over = new Set<string>();
  for (const stored of replaced) {
    if (await tryEnd(stored)) over.add(stored.connectionId);
  }
  if (over.size > 0) removeKeys(over);
  // Said from what is stored: another run may have ended what this one could not.
  return (readMarketplaceConnection()?.replaced.length ?? 0) === 0;
}

/** Activates the stored key, if one waits. The new one then replaces the old. */
async function activatePendingKey(): Promise<ConnectOutcome | null> {
  const pending = readMarketplaceConnection()?.pending;
  if (!pending) return null;
  const { connectionId } = pending;
  const answer = await activateConnection(openKey(pending));
  if (!answer.ok) {
    // Said only once the record holds it: a refusal that could not be written
    // leaves the key waiting, and the word says so.
    const stillWaits = () => readMarketplaceConnection()?.pending?.connectionId === connectionId;
    if (isStaff(answer)) {
      // Refused: it never waits for an activation again, ended or not.
      if (await tryEnd(pending)) removeKeys(new Set([connectionId]));
      else {
        updateMarketplaceConnection((current) =>
          current?.pending?.connectionId === connectionId
            ? { ...current, pending: null, replaced: [...current.replaced, current.pending] }
            : undefined,
        );
      }
      return stillWaits() ? "activation_pending" : "staff_account";
    }
    if (isOver(answer)) {
      removeKeys(new Set([connectionId]));
      if (stillWaits()) return "activation_pending";
      return answer.code === "cinatra.account_ended" ? "account_ended" : "not_activated";
    }
  } else {
    updateMarketplaceConnection((current) => {
      if (current?.pending?.connectionId !== connectionId) return undefined;
      return {
        ...current,
        active: { ...onlyKey(current.pending), ...answer.data },
        pending: null,
        replaced: [...current.replaced, ...(current.active ? [onlyKey(current.active)] : [])],
      };
    });
  }
  // From here the word is said from what is stored, after every wait: a read or
  // an end may have run meanwhile, and a write may have failed.
  const isActive = () => readMarketplaceConnection()?.active?.connectionId === connectionId;
  if (!isActive()) {
    return readMarketplaceConnection()?.pending?.connectionId === connectionId ? "activation_pending" : "not_activated";
  }
  const oldEnded = await endReplacedKeys();
  if (!isActive()) return "not_activated";
  return oldEnded ? "connected" : "connected_old_not_ended";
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

const withoutActive = (): MarketplaceConnectionStatus => ({
  status: readMarketplaceConnection()?.pending ? "activation_pending" : "not_connected",
});

/** Reads the connection as the marketplace has it now, and finishes what waits. */
export async function refreshMarketplaceConnection(): Promise<MarketplaceConnectionStatus> {
  await activatePendingKey();
  await endReplacedKeys();
  const active = readMarketplaceConnection()?.active;
  if (!active) return withoutActive();
  const answer = await readConnection(openKey(active));
  if (answer.ok) {
    updateMarketplaceConnection((current) =>
      current?.active?.connectionId === active.connectionId
        ? { ...current, active: { ...onlyKey(current.active), ...answer.data } }
        : undefined,
    );
  } else if (isOver(answer)) {
    removeKeys(new Set([active.connectionId]));
  }
  // The record may have changed while the answer was on its way: say what it holds now.
  const now = readMarketplaceConnection()?.active;
  if (!now) return withoutActive();
  if (answer.ok || now.connectionId !== active.connectionId) return { status: "connected", connection: details(now) };
  // Not reached, or refused while the account is staff: the key stays.
  return {
    status: isStaff(answer) ? "staff_account" : "unreachable",
    connection: details(now),
  };
}

/**
 * Ends the connection and removes its keys. When the marketplace cannot be
 * reached the keys go all the same, and `endedOnMarketplace` says so.
 */
export async function endMarketplaceConnection(): Promise<{ ended: boolean; endedOnMarketplace: boolean }> {
  // A request still on its way must not connect again afterwards.
  writeMetadataValueToDatabase(REQUEST_KEY, null);
  const mark = markChanged();
  const record = readMarketplaceConnection();
  const keys = record
    ? [record.active, record.pending, ...record.replaced].filter((stored) => stored !== null)
    : [];
  let endedOnMarketplace = true;
  for (const stored of keys) {
    if (!(await tryEnd(stored))) endedOnMarketplace = false;
  }
  const ended = keys.length === 0 || removeKeys(new Set(keys.map((stored) => stored.connectionId)), mark);
  return { ended, endedOnMarketplace };
}
