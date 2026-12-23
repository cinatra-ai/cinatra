"use client";

import { useEffect } from "react";
import * as Sentry from "@sentry/nextjs";

import { DEFAULT_PACK_DARK } from "../../packages/design/src/brand/colors";

import { Button } from "@/components/ui/button";
import { shouldExposeErrorDetails } from "@/lib/client-trust";

/**
 * Global error boundary for the root layout.
 * Without this file, any unhandled exception in a root-level Server Component
 * (including layout.tsx) produces a completely blank/white page in Next.js
 * App Router — no error overlay, no feedback to the user.
 *
 * This boundary catches such exceptions and displays the error details so the
 * developer can identify the actual root cause instead of seeing a blank page.
 *
 * The page replaces the root layout, so the app style sheet and the theme
 * provider are not there. It paints the default pack's dark values inline,
 * from the one constant that packages/design/scripts/generate-brand-colors.mjs
 * writes from tokens.css (cinatra#4729). It holds no colour literal.
 */
const C = DEFAULT_PACK_DARK;
export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  // Forward root-level exceptions to Sentry. No-op when Sentry was not
  // initialized (SENTRY_DSN unset).
  useEffect(() => {
    try {
      Sentry.captureException(error);
    } catch {
      // Sentry-internal failures must not crash the error boundary itself.
    }
  }, [error]);

  // In production, internal error details (name / message / stack) can leak
  // file paths and application logic to end users, so they are suppressed and
  // only the opaque digest is shown. Developers still get full details in
  // non-production builds.
  const showErrorDetails = shouldExposeErrorDetails(process.env.NODE_ENV);

  return (
    <html>
      <body
        style={{
          margin: 0,
          padding: "2rem",
          fontFamily: "system-ui, sans-serif",
          background: C.background,
          color: C.foreground,
          minHeight: "100vh",
        }}
      >
        <div
          style={{
            maxWidth: "600px",
            margin: "0 auto",
            paddingTop: "4rem",
          }}
        >
          <h1 style={{ color: C.destructive, fontSize: "1.5rem", marginBottom: "1rem" }}>
            Application Error
          </h1>
          <p style={{ color: C.mutedForeground, marginBottom: "1.5rem" }}>
            An unexpected error occurred while rendering the application.
          </p>
          {(showErrorDetails || error?.digest) && (
            <div
              style={{
                background: C.card,
                border: `1px solid ${C.border}`,
                borderRadius: "8px",
                padding: "1rem",
                marginBottom: "1.5rem",
                fontFamily: "monospace",
                fontSize: "0.875rem",
              }}
            >
              {showErrorDetails && (
                <div style={{ color: C.destructive, marginBottom: "0.5rem" }}>
                  {error?.name ?? "Error"}: {error?.message ?? "Unknown error"}
                </div>
              )}
              {error?.digest && (
                <div style={{ color: C.mutedForeground }}>
                  Digest: {error.digest}
                </div>
              )}
              {showErrorDetails && error?.stack && (
                <pre
                  style={{
                    color: C.mutedForeground,
                    marginTop: "0.75rem",
                    whiteSpace: "pre-wrap",
                    wordBreak: "break-word",
                    fontSize: "0.75rem",
                  }}
                >
                  {error.stack}
                </pre>
              )}
            </div>
          )}
          <Button
            type="button"
            onClick={reset}
            style={{
              background: C.primary,
              color: C.primaryForeground,
              border: "none",
              borderRadius: "6px",
              padding: "0.5rem 1rem",
              cursor: "pointer",
              fontSize: "0.875rem",
            }}
          >
            Try again
          </Button>
        </div>
      </body>
    </html>
  );
}
