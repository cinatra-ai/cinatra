"use client";

/**
 * The trader question of the vendor application form (surface:
 * vendor-application-trader-question) on the conformance harness. The shipped
 * form of the "Apply for vendor status" dialog, drawn inline in two fixed
 * states: unanswered with its inline refusal, and answered. Fixed props only:
 * no session, token, seed or network, and no submission posts (previewOnly).
 * Nothing of the form is restyled here.
 */
import { Button } from "@/components/ui/button";
import { VendorApplicationForm } from "@/app/configuration/environment/become-a-vendor-card";

const FIXTURE_PROPS = {
  displayName: "Harbor Tools",
  termsVersion: "1.0.0",
  termsDigest: "sha256:fixture",
  termsUrl: "",
} as const;

function FixtureCancel() {
  return (
    <Button type="button" variant="ghost">
      Cancel
    </Button>
  );
}

export function VendorApplicationTraderFixture() {
  return (
    <div data-surface-id="vendor-application-trader-question" className="flex flex-col gap-8">
      <section aria-label="Trader question unanswered" data-state="unanswered">
        <VendorApplicationForm
          {...FIXTURE_PROPS}
          cancel={<FixtureCancel />}
          idPrefix="fixture-unanswered-"
          initialTermsAccepted
          previewOnly
          initialTraderMissing
        />
      </section>
      <section aria-label="Trader question answered" data-state="answered">
        <VendorApplicationForm
          {...FIXTURE_PROPS}
          cancel={<FixtureCancel />}
          idPrefix="fixture-answered-"
          initialTrader="yes"
          initialTermsAccepted
          previewOnly
        />
      </section>
    </div>
  );
}
