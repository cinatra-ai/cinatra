/**
 * What places a drawn element: its classes for the position, the edges, the
 * size, the margins and the shift, in any variant, and each declaration of its
 * own style attribute. The library sets `pointer-events` there, which places
 * nothing. A ground that the host stylesheet places has `fixed inset-0` and
 * nothing more; anything else would win against the host or change its edges.
 */
const PLACES =
  /^(static|fixed|absolute|relative|sticky|hidden|contents|((inset|top|left|right|bottom|start|end|w|h|size|min|max|m|mx|my|mt|mr|mb|ml|ms|me|translate|scale|rotate|skew|transform)(-|$)).*)$/;

export function placementOf(drawn: Element): string[] {
  const classes = drawn.className.split(/\s+/).filter((word) => {
    const utility = word.replace(/^.*:(?![^[]*\])/, "").replace(/^!|!$/g, "").replace(/^-/, "");
    return PLACES.test(utility) || /^\[(position|inset|top|left|right|bottom|width|height|margin|transform|translate)\b/.test(utility);
  });
  const own = (drawn.getAttribute("style") ?? "").split(";").map((part) => part.trim());
  return [...classes, ...own.filter((part) => part !== "" && !part.startsWith("pointer-events:"))];
}
