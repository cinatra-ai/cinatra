// The one reading of a `connection-configuration-presence` answer. The
// connection preflight (connection-use-gate.ts) and the host service member
// that publishes a presence reader to extensions both use it, so they cannot
// read the same answer differently.

export type ConnectionConfigurationPresenceState = "present" | "absent" | "unknown";

/**
 * The state of a presence reader's answer. Only a non-array object whose one
 * own key is `state`, with the value `present`, `absent` or `unknown`, is read;
 * every other answer is `unknown`.
 */
export function readConfigurationPresenceState(result: unknown): ConnectionConfigurationPresenceState {
  if (!result || typeof result !== "object" || Array.isArray(result)) return "unknown";
  const keys = Reflect.ownKeys(result);
  if (keys.length !== 1 || keys[0] !== "state") return "unknown";
  const observed = (result as { state: unknown }).state;
  return observed === "present" || observed === "absent" ? observed : "unknown";
}

/**
 * Calls a presence reader and returns a NEW object with the one key `state`.
 * A throw or any answer `readConfigurationPresenceState` does not accept
 * becomes `{ state: "unknown" }`, so no other field or error text passes on.
 */
export async function projectConfigurationPresence(
  read: () => Promise<unknown>,
): Promise<{ state: ConnectionConfigurationPresenceState }> {
  try {
    return { state: readConfigurationPresenceState(await read()) };
  } catch {
    return { state: "unknown" };
  }
}
