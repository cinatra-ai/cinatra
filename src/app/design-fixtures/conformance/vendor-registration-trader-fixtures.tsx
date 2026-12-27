"use client";

/**
 * The two forms that register this instance as a marketplace vendor, with the
 * trader question, on the conformance harness: the setup wizard's name form
 * (surface: setup-name-trader-question) and the registration form of the
 * Cinatra Marketplace card (surface: marketplace-register-trader-question).
 * Both are the shipped forms in fixed states. Fixed props only: no session,
 * token, seed or network, and no submission posts (previewOnly). Nothing of
 * the forms is restyled here.
 */
import type { ReactNode } from "react";

import { MarketplaceRegisterForm } from "@/app/configuration/environment/marketplace-register-form";
import { InstanceNameForm } from "@/app/setup/name/instance-name-form";
import { NamespaceValidationProvider } from "@/app/setup/name/instance-namespace-input";

/** One fixed state under a visible label, so a still capture names it. */
function FixtureState({ label, state, children }: { label: string; state: string; children: ReactNode }) {
  return (
    <section aria-label={label} data-state={state} className="flex flex-col gap-3">
      <p className="text-sm font-medium text-muted-foreground">
        {`${label} (state: ${state})`}
      </p>
      {children}
    </section>
  );
}

const DISPLAY_NAME = "Harbor Tools";
const NAMESPACE = "harbor-tools";

function NameForm({ idPrefix, initialMissing }: { idPrefix: string; initialMissing?: boolean }) {
  return (
    <NamespaceValidationProvider initialValue={NAMESPACE} initialDisplayName={DISPLAY_NAME}>
      <InstanceNameForm
        displayName={DISPLAY_NAME}
        namespace={NAMESPACE}
        isMarketplaceManaged
        asksTrader
        idPrefix={idPrefix}
        initialMissing={initialMissing}
        previewOnly
      />
    </NamespaceValidationProvider>
  );
}

export function SetupNameTraderFixture() {
  return (
    <div data-surface-id="setup-name-trader-question" className="flex flex-col gap-8">
      <FixtureState label="Name form asking the trader question" state="asking">
        <NameForm idPrefix="fixture-name-asking-" />
      </FixtureState>
      <FixtureState label="Name form with the trader question unanswered" state="unanswered">
        <NameForm idPrefix="fixture-name-unanswered-" initialMissing />
      </FixtureState>
    </div>
  );
}

export function MarketplaceRegisterTraderFixture() {
  return (
    <div data-surface-id="marketplace-register-trader-question" className="flex flex-col gap-8">
      <FixtureState label="Registration form asking the trader question" state="asking">
        <MarketplaceRegisterForm askTrader idPrefix="fixture-register-asking-" previewOnly />
      </FixtureState>
      <FixtureState label="Registration form with the trader question unanswered" state="unanswered">
        <MarketplaceRegisterForm
          askTrader
          idPrefix="fixture-register-unanswered-"
          initialMissing
          previewOnly
        />
      </FixtureState>
      <FixtureState label="Registration form with a recorded answer" state="recorded">
        <MarketplaceRegisterForm askTrader={false} previewOnly />
      </FixtureState>
    </div>
  );
}
