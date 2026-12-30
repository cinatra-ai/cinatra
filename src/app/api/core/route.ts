import { NextResponse } from "next/server";

export async function GET() {
  return NextResponse.json({
    name: "Cinatra Core API",
    version: "1.0.0",
    // Only routes that exist under /api/core are listed; today there are none.
    routes: {},
  });
}
