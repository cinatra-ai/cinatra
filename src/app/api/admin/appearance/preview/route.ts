import { NextResponse } from "next/server";
import { getActorContext } from "@/lib/auth-session";
import { rejectCrossOrigin } from "@/lib/admin-origin-guard";
import type { PreviewResponse } from "@/lib/theme/builder-view-model";
import { derivePalette, parseBrandInputs } from "@/lib/theme/derive-palette";
import { DEFAULT_THEME_PACK } from "@/lib/mode";
import { isThemePack } from "@/lib/theme/operator-theme";
import { readOperatorTheme } from "@/lib/theme/operator-theme-store";
import { validateOperatorTheme } from "@/lib/theme/validate-overrides";

// THE PREVIEW ROAD of the theme builder (cinatra#4731). The screen never holds
// a client copy of the rules: every candidate is derived and measured here with
// the same validator the save road (PUT ../appearance) runs, and nothing is
// stored, audited or read from the store. Platform-admin only, same-origin
// enforced, like PUT. The body carries one of:
//
//   { brand: { accent, secondaryAccent?, neutralTint?, radiusStep? } }
//       derive a diff over the pack and measure it; the answer carries the
//       derived set, every adjustment (what moved and why), the measurements
//       and the refusals (empty by construction).
//   { set: <candidate operator theme>, expert?: boolean }
//       measure a hand-edited candidate; the answer carries the measurements
//       and every refusal, `ok: false` when the save road would refuse it.
//
// A candidate that fails is a measurement result, not an error: 200 with
// `ok: false`. 400 is reserved for a body that is not the envelope.

export async function POST(request: Request) {
  const crossOrigin = rejectCrossOrigin(request);
  if (crossOrigin) return crossOrigin;

  const actor = await getActorContext();
  if (!actor) {
    return NextResponse.json({ error: "Authentication required." }, { status: 401 });
  }
  if (actor.platformRole !== "platform_admin") {
    return NextResponse.json({ error: "Platform administrator required." }, { status: 403 });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "The body must be JSON." }, { status: 400 });
  }
  const envelope = typeof body === "object" && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
  const hasBrand = envelope !== null && envelope.brand !== undefined;
  const hasSet = envelope !== null && envelope.set !== undefined;
  if (!envelope || hasBrand === hasSet) {
    return NextResponse.json({ error: "The body must carry either a `brand` object or a `set` object." }, { status: 400 });
  }

  if (hasBrand) {
    const parsed = parseBrandInputs(envelope.brand);
    if (!parsed.ok) {
      const response: PreviewResponse = { ok: false, set: null, measurements: [], refusals: [], problems: parsed.problems };
      return NextResponse.json(response);
    }
    // The diff is derived over the pack the draft names, else the instance's
    // stored pack, else the default pack (cinatra#4728).
    const pack = isThemePack(envelope.pack) ? envelope.pack : (readOperatorTheme()?.pack ?? DEFAULT_THEME_PACK);
    const derived = derivePalette(parsed.inputs, pack);
    const response: PreviewResponse = {
      ok: derived.refusals.length === 0,
      set: derived.set,
      measurements: derived.measurements,
      refusals: derived.refusals,
      adjustments: derived.adjustments,
      inputs: derived.inputs,
    };
    return NextResponse.json(response);
  }

  const result = validateOperatorTheme(envelope.set, { expert: envelope.expert === true });
  const response: PreviewResponse = {
    ok: result.ok,
    set: result.value,
    measurements: result.measurements,
    refusals: result.refusals,
    warnings: result.warnings,
  };
  return NextResponse.json(response);
}
