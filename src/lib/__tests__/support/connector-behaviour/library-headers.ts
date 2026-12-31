// A client library writes its own version, and the system it runs on, into these headers.
// They change with a library or a machine and not with what a connector does.
export const libraryHeaders = new Set(["x-goog-api-client", "x-stainless-arch", "x-stainless-lang", "x-stainless-os",
  "x-stainless-package-version", "x-stainless-runtime", "x-stainless-runtime-version"])
