import { build, type Metafile } from "esbuild"
import { readFileSync } from "node:fs"
import { dirname, resolve, sep } from "node:path"
import { pathToFileURL } from "node:url"
import { STATIC_EXTENSION_MANIFEST as manifest } from "../../../generated/extensions.server"

export const support = resolve("src/lib/__tests__/support/connector-behaviour")

/** Bundles the child process. `functions` are those of the connectors it can call, as `functionsOf` names them. */
export async function bundle(outdir: string, runId: string, functions: string[]) {
  const { metafile } = await build({
    define: { __CONNECTOR_RUN_ID__: JSON.stringify(runId) },
    entryPoints: [resolve(support, "child.ts")],
    bundle: true, splitting: true, format: "esm", platform: "node", target: "node22",
    outdir, outExtension: { ".js": ".mjs" }, jsx: "automatic", logLevel: "error", metafile: true,
    loader: { ".css": "empty", ".svg": "empty", ".png": "empty", ".node": "copy" },
    banner: { js: 'import{createRequire as __cr}from"node:module";const require=__cr(import.meta.url);' },
    plugins: [{
      name: "host",
      setup(plugin) {
        plugin.onResolve({ filter: /^next\/(headers|cache)$/ }, ({ path }) =>
          ({ path: resolve(support, path.slice(5) + ".ts") }))
        // The first session read of a process registers the built-in assistants, unrelated to connectors.
        plugin.onResolve({ filter: /^@\/lib\/assistant-agent-registration$/ }, () =>
          ({ path: resolve(support, "assistants.ts") }))
        plugin.onResolve({ filter: /^connector-functions$/ }, () => ({ path: "functions", namespace: "functions" }))
        plugin.onLoad({ filter: /.*/, namespace: "functions" }, () => ({
          resolveDir: resolve(),
          contents: "export const functions = {" + functions.map(entry => {
            const [file, name] = entry.split("#")
            const packageName = file.split("/", 2).join("/")
            const path = resolve(manifest[packageName].sourceDir, file.slice(packageName.length + 1))
            return JSON.stringify(entry) + ": async () => (await import(" + JSON.stringify(path) + "))[" + JSON.stringify(name) + "]"
          }).join() + "}",
        }))
        plugin.onResolve({ filter: /^server-only$/ }, () => ({ path: "server-only", namespace: "empty" }))
        plugin.onLoad({ filter: /.*/, namespace: "empty" }, () => ({ contents: "" }))

        // Host modules resolve assets and package entry points relative to their source.
        plugin.onLoad({ filter: /\.tsx?$/ }, ({ path }) => {
          const source = readFileSync(path, "utf8")
          if (!/\bimport\.meta\b|\b__dirname\b/.test(source)) return
          const meta = { url: pathToFileURL(path).href, dirname: dirname(path), filename: path }
          const contents = "const __meta = " + JSON.stringify(meta) + ";" + source
            .replace(/\bimport\.meta\b/g, "__meta")
            .replace(/(?<![\w.$])__dirname\b/g, JSON.stringify(meta.dirname))
          return { contents, loader: path.endsWith("x") ? "tsx" : "ts" }
        })
        plugin.onResolve({ filter: /^[^./]/ }, async ({ path, pluginData, resolveDir, importer, kind }) => {
          if (pluginData || path.startsWith("@/")) return
          const result = await plugin.resolve(path, { resolveDir, importer, kind, pluginData: true })
          if (result.errors.length) return { path, external: true }
          if (result.external || !result.path.includes("node_modules/")) return result
          return { path: kind === "require-call" ? result.path : pathToFileURL(result.path).href, external: true }
        })
      },
    }],
  })
  return metafile
}

export function checkInputs({ inputs }: Metafile, names: string[], service: string) {
  const files = Object.keys(inputs).map(file => resolve(file)).filter(file => file.startsWith(resolve() + sep))
  const route = "src/app/api/extensions/[installId]/actions/[actionId]/route.ts"
  if (!files.includes(resolve(route))) throw new Error("Missing bundle input: " + route)
  for (const name of [...names, service]) {
    const dir = manifest[name]?.sourceDir
    if (!dir || !files.some(file => file.startsWith(resolve(dir) + sep))) throw new Error("Missing bundle input: " + name)
  }
}
