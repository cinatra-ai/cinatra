declare module "connector-functions" {
  /** Written by bundle.ts: the functions of the listed connectors, by `<package>/<file>#<name>`. */
  export const functions: Record<string, () => Promise<(input: unknown) => Promise<unknown>>>
}
