type Scope = { scope?: "app" | "user"; userId?: string }
type Address = { providerConfigKey: string; connectionId: string }
type Saved = Address & Scope & {
  connectorKey: string
  connectedAt?: string
  displayName?: string
  email?: string
  metadata?: unknown
}
type Import = Address & {
  connectorKey?: string
  credentials: unknown
  metadata?: unknown
  endUser?: { display_name?: string; email?: string }
}

const fixedMap = (prefix: string): Record<string, string> =>
  new Proxy({}, { get: (_, key) => prefix + String(key) })
export const connectionIds = fixedMap("connection for "), providerConfigKeys = fixedMap("provider for ")

function matches(row: Saved, filter?: Scope) {
  return !filter?.scope || (row.scope === filter.scope &&
    (filter.scope !== "user" || row.userId === filter.userId))
}

export function connectionService() {
  const providerEntries = new Set<string>()
  const saved = new Map<string, Saved[]>()
  const held = new Map<string, Import>()
  const address = (provider: string, id: string) => JSON.stringify([provider, id])
  let refuse = false

  function list(key: string, filter?: Scope) {
    return structuredClone((saved.get(key) ?? []).filter(row => matches(row, filter)))
  }

  async function save(key: string, record: Omit<Saved, "connectorKey">,
                      options?: Scope & { multiple?: boolean }) {
    const row: Saved = {
      connectorKey: key, connectedAt: new Date().toISOString(),
      scope: options?.scope ?? "app",
      userId: options?.scope === "user" ? options.userId : undefined,
      ...structuredClone(record),
    }
    const others = options?.multiple ? list(key).filter(old =>
      old.connectionId !== row.connectionId &&
      !(row.scope === "user" && matches(old, row))) : []
    saved.set(key, [...others, row])
    const imported = held.get(address(row.providerConfigKey, row.connectionId))
    if (imported) imported.connectorKey ??= key
  }

  const impl = {
    providerConfigKeys, connectionIds,
    isNangoConfigured: () => true,
    getNangoStatus: () => ({ status: "connected", detail: "Connected." }),
    getNangoFrontendConfig: () => ({}),
    async ensureNangoIntegration(input: { providerConfigKey: string }) {
      providerEntries.add(input.providerConfigKey)
    },
    async ensureNangoConnectorIntegration(key: string) {
      providerEntries.add(providerConfigKeys[key])
    },
    listSavedNangoConnections: list,
    getPrimarySavedNangoConnection: (key: string, filter?: Scope) => list(key, filter)[0] ?? null,
    saveNangoConnectionRecord: save,
    async removeNangoConnectionRecord(key: string, id: string, filter?: Scope) {
      saved.set(key, list(key).filter(row => row.connectionId !== id || !matches(row, filter)))
    },
    async clearNangoConnectionRecords(key: string, filter?: Scope) {
      saved.set(key, list(key).filter(row => !matches(row, filter)))
    },
    async importNangoConnection(input: Import) {
      if (!providerEntries.has(input.providerConfigKey)) {
        throw new Error("The connection service has no provider entry for this key.")
      }
      if (refuse) {
        refuse = false
        throw new Error("The connection service refused the key.")
      }
      const { providerConfigKey, connectionId, connectorKey, metadata, endUser } = input
      held.set(address(providerConfigKey, connectionId), structuredClone(input))
      // All single-key definitions in this round default to one connection.
      if (connectorKey) await save(connectorKey, {
        providerConfigKey, connectionId, metadata,
        displayName: endUser?.display_name, email: endUser?.email,
      })
      return { connection_id: connectionId, provider_config_key: providerConfigKey }
    },
    async getNangoCredentials(provider: string, id: string) {
      return structuredClone(held.get(address(provider, id))?.credentials ?? null)
    },
    async deleteNangoConnection(provider: string, id: string) {
      held.delete(address(provider, id))
    },
  }
  return {
    impl,
    refuseNext() { refuse = true },
    snapshot: () => ({
      providers: [...providerEntries].sort(),
      saved: [...saved.values()].flat(),
      held: [...held.values()],
    }),
  }
}
