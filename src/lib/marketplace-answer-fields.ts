// The one reading of the time and of the page address in an answer of the
// marketplace. The settings section (packages/extensions) and the submit route
// for the command line both read them here. It has no imports.

/** An address longer than this is not passed on. */
const MAX_LINK_LENGTH = 2048;

/** The time of `value`, which the marketplace writes as `YYYY-MM-DD HH:MM:SS` in UTC. */
export function marketplaceTime(value: unknown): number | null {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value)) return null;
  const iso = `${value.replace(" ", "T")}.000Z`;
  const time = Date.parse(iso);
  // A day that does not exist is moved to another one by the parser.
  return Number.isNaN(time) || new Date(time).toISOString() !== iso ? null : time;
}

/** `value` when it is an https address of the configured marketplace. */
export function marketplaceLink(value: unknown, marketplaceUrl: string): string | null {
  if (typeof value !== "string" || value.length > MAX_LINK_LENGTH || /[\s\p{Cc}\p{Cf}]/u.test(value)) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username !== "" || url.password !== "") return null;
    // Encoding can make the address longer than the value was.
    return url.host === new URL(marketplaceUrl).host && url.href.length <= MAX_LINK_LENGTH ? url.href : null;
  } catch {
    return null;
  }
}
