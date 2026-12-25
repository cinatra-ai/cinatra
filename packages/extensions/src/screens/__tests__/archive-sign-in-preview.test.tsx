import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

// Outside this package's sandbox, and not drawn by the text under test.
vi.mock("@/components/ui/field", () => ({ FieldError: () => null }));
vi.mock("@/components/ui/label", () => ({ Label: () => null }));
vi.mock("@/components/ui/textarea", () => ({ Textarea: () => null }));
vi.mock("@/lib/cinatra-toast", () => ({ toast: { error: () => {} } }));
vi.mock("@/components/ui/dialog", () => ({
  Dialog: () => null,
  DialogContent: () => null,
  DialogDescription: () => null,
  DialogFooter: () => null,
  DialogHeader: () => null,
  DialogTitle: () => null,
}));

import { ArchiveActionForm } from "../extension-settings-actions";

function preview(props: { dependents?: string[]; signInPeople?: number }): string | undefined {
  const html = renderToStaticMarkup(
    <ArchiveActionForm action={async () => {}} displayName="Acme Login" {...props} />,
  );
  return html
    .match(/<p data-slot="archive-dependents-preview"[^>]*>(.*?)<\/p>/)?.[1]
    .replaceAll("&quot;", '"');
}

const SIGN_IN =
  'The sign-in page uses it, and 3 people who sign in with it have no password. Each of them must first set one with "Forgot your password?" on the sign-in page.';

describe("the text above the Archive button", () => {
  it("says who needs the extension to sign in", () => {
    expect(preview({ signInPeople: 3 })).toBe(SIGN_IN);
  });
  it("keeps the dependents and adds the sign-in", () => {
    expect(preview({ dependents: ["Acme Mail"], signInPeople: 3 })).toBe(
      `Required by Acme Mail — archive or detach it first. ${SIGN_IN}`,
    );
  });
  it("is absent when nothing needs the extension", () => {
    expect(preview({ signInPeople: 0 })).toBeUndefined();
  });
});
