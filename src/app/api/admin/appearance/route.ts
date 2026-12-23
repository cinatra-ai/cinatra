import { NextResponse } from "next/server";
import { getActorContext } from "@/lib/auth-session";
import { rejectCrossOrigin } from "@/lib/admin-origin-guard";
import {
  OperatorThemeAuditError,
  OperatorThemeAuthzError,
  OperatorThemeRefusedError,
  resetOperatorTheme,
  updateOperatorTheme,
} from "@/lib/admin/operator-theme-mutation";
import { readOperatorTheme } from "@/lib/theme/operator-theme-store";
import { emptyOperatorTheme } from "@/lib/theme/operator-theme";
import { measureOperatorTheme } from "@/lib/theme/validate-overrides";

// The management record of the instance appearance (cinatra#4730). Every
// visitor receives the RESOLVED presentation through the root layout; only a
// platform admin reads or writes the record itself. Same conventions as the
// sibling admin routes: cookie-backed, same-origin enforced on mutation,
// authority and audit inside the shared chokepoint.

function requestId(request: Request): string | undefined {
  return request.headers.get("x-request-id") ?? undefined;
}

export async function GET() {
  const actor = await getActorContext();
  if (!actor) {
    return NextResponse.json({ error: "Authentication required." }, { status: 401 });
  }
  if (actor.platformRole !== "platform_admin") {
    return NextResponse.json({ error: "Platform administrator required." }, { status: 403 });
  }
  const set = readOperatorTheme() ?? emptyOperatorTheme();
  const { measurements } = measureOperatorTheme(set);
  return NextResponse.json({ set, measurements });
}

export async function PUT(request: Request) {
  const crossOrigin = rejectCrossOrigin(request);
  if (crossOrigin) return crossOrigin;

  const actor = await getActorContext();
  if (!actor) {
    return NextResponse.json({ error: "Authentication required." }, { status: 401 });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "The body must be JSON." }, { status: 400 });
  }
  const envelope = typeof body === "object" && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
  if (!envelope || typeof envelope.set !== "object" || envelope.set === null) {
    return NextResponse.json({ error: "The body must carry a `set` object." }, { status: 400 });
  }

  try {
    const set = await updateOperatorTheme({
      actor,
      candidate: envelope.set,
      expert: envelope.expert === true,
      requestId: requestId(request),
    });
    const { measurements } = measureOperatorTheme(set);
    return NextResponse.json({ set, measurements });
  } catch (error) {
    if (error instanceof OperatorThemeRefusedError) {
      // 422: the body is well-formed JSON the validator refused; every refusal
      // rides along so the screen can show each one at its row.
      return NextResponse.json({ error: error.message, refusals: error.refusals }, { status: 422 });
    }
    if (error instanceof OperatorThemeAuthzError) {
      return NextResponse.json({ error: error.message }, { status: 403 });
    }
    if (error instanceof OperatorThemeAuditError) {
      return NextResponse.json({ error: error.message }, { status: 503 });
    }
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Unable to update the instance appearance." },
      { status: 500 },
    );
  }
}

export async function DELETE(request: Request) {
  const crossOrigin = rejectCrossOrigin(request);
  if (crossOrigin) return crossOrigin;

  const actor = await getActorContext();
  if (!actor) {
    return NextResponse.json({ error: "Authentication required." }, { status: 401 });
  }
  try {
    await resetOperatorTheme({ actor, requestId: requestId(request) });
    return NextResponse.json({ set: emptyOperatorTheme() });
  } catch (error) {
    if (error instanceof OperatorThemeAuthzError) {
      return NextResponse.json({ error: error.message }, { status: 403 });
    }
    if (error instanceof OperatorThemeAuditError) {
      return NextResponse.json({ error: error.message }, { status: 503 });
    }
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Unable to reset the instance appearance." },
      { status: 500 },
    );
  }
}
