import { MessageChannel, receiveMessageOnPort, Worker } from "node:worker_threads"
import { vi } from "vitest"
import { freshDatabase } from "./server"

type Product = typeof import("@/lib/postgres-sync")

export async function connection(missing: (what: string) => never) {
  const connectionString = freshDatabase()
  const { serializeWorkerError, resultsOrThrow } = await vi.importActual<Product>("@/lib/postgres-sync")
  const timeout = Number(process.env.POSTGRES_SYNC_TIMEOUT_MS)
  const source = `
    const { workerData: { port, signal, connectionString } } = require("node:worker_threads")
    const { Client } = require("pg")
    const serialize = (${serializeWorkerError.toString()})
    const client = new Client({ connectionString })
    const ready = client.connect().then(() => null, error => error)

    port.on("message", async text => {
      if (text === "close") {
        await client.end()
        port.close()
        return
      }
      let reply
      try {
        const error = await ready
        if (error) throw error
        const { queries, transaction } = JSON.parse(text)
        const results = []
        if (transaction) await client.query("BEGIN")
        for (const query of queries) {
          const { rows, rowCount } = await client.query(query.text, query.values || [])
          results.push({ rows, rowCount: typeof rowCount === "number" ? rowCount : 0 })
        }
        if (transaction) await client.query("COMMIT")
        reply = JSON.stringify({ results })
      } catch (error) {
        reply = JSON.stringify({ error: serialize(error) })
      }
      try {
        await client.query("ROLLBACK")
        await client.query("DISCARD ALL")
      } catch (error) {
        reply = JSON.stringify({ error: serialize(error) })
      }
      port.postMessage(reply)
      Atomics.store(signal, 0, 1)
      Atomics.notify(signal, 0)
    })
  `
  function start() {
    const { port1, port2 } = new MessageChannel()
    const signal = new Int32Array(new SharedArrayBuffer(4))
    const worker = new Worker(source, {
      eval: true, workerData: { port: port2, signal, connectionString }, transferList: [port2],
    })
    const exited = new Promise<void>(resolve => worker.once("exit", () => resolve()))
    return { worker, signal, port: port1, exited }
  }
  let current: ReturnType<typeof start> | undefined
  const run: Product["runPostgresQueriesSync"] = input => {
    if (input.connectionString !== connectionString) missing("another database connection")
    const { worker, signal, port } = current ??= start()
    Atomics.store(signal, 0, 0)
    port.postMessage(JSON.stringify({ queries: input.queries, transaction: input.transaction === true }))
    const ms = input.timeoutMs ?? (Number.isFinite(timeout) && timeout > 0 ? timeout : 30_000)
    if (Atomics.wait(signal, 0, 0, ms) === "timed-out") {
      current = undefined
      port.close()
      void worker.terminate()
      throw new Error("Timed out while executing Postgres query.")
    }
    return resultsOrThrow(JSON.parse(receiveMessageOnPort(port)!.message))
  }
  return {
    run,
    async close() {
      if (!current) return
      current.port.postMessage("close")
      await current.exited
      current.port.close()
    },
  }
}
