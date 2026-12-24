// The one rule for "this value names a registry host" (cinatra#5565). The trust
// classifier reads it for a package address and for the activation allowlist,
// the trust configuration for the marketplace address, and the deployment
// configuration when it validates an address. Pure: no imports, no I/O.

/**
 * Whether a host (`name` or `name:port`, the form of `URL.host`) names a host a
 * registry can have: a name with no empty label and no character that cannot
 * stand in a host. One trailing dot (the fully qualified spelling) is allowed.
 * `""`, `"."`, `".."`, `".:4873"` and `"a..b"` are refused.
 */
export function isRegistryHost(host: string): boolean {
  const name = host.replace(/:\d+$/, "").replace(/\.$/, "");
  return !/[\s/\\@?#]/.test(name) && name.split(".").every((label) => label !== "");
}

/**
 * The lowercased host of a registry address, or null when the address is absent,
 * does not parse, is not http or https, or names no registry host.
 */
export function registryHostOfAddress(registryUrl: string | null | undefined): string | null {
  if (!registryUrl) return null;
  try {
    const { protocol, host } = new URL(registryUrl);
    if (protocol !== "https:" && protocol !== "http:") return null;
    return isRegistryHost(host) ? host.toLowerCase() : null;
  } catch {
    return null;
  }
}
