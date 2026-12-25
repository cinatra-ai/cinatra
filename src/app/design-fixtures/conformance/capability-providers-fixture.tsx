/**
 * The provider choice section of the Connectors page (surface:
 * capability-providers) on the conformance harness: the shipped section in
 * three fixed states. Sample data only: no session, seed, registry or settings
 * store. The sample capability ids are not ones the host reads a choice for,
 * so a submitted card stores nothing. Nothing of the section is restyled here.
 */
import type { ReactNode } from "react";

import type { CapabilityProviderChoice } from "../../../../packages/connectors/src/capability-provider-choices";
import { CapabilityProviderSection } from "../../../../packages/connectors/src/capability-provider-section";

const AUTOMATIC: CapabilityProviderChoice = {
  capability: "fixture-blog",
  label: "Blog",
  automatic: "Automatic uses none while more than one can be used.",
  stored: "",
  options: [
    { value: "fixture-harbor-blog", label: "Harbor Blog" },
    { value: "fixture-lantern-blog", label: "Lantern Blog" },
  ],
};

const CHOSEN: CapabilityProviderChoice = {
  capability: "fixture-crm",
  label: "CRM",
  automatic: "Automatic uses none while more than one can be used.",
  stored: "fixture-lantern-crm",
  options: [
    { value: "fixture-harbor-crm", label: "Harbor CRM" },
    { value: "fixture-lantern-crm", label: "Lantern CRM" },
  ],
};

const STORED_NOT_USABLE: CapabilityProviderChoice = {
  capability: "fixture-email",
  label: "Email",
  automatic: "Automatic uses Harbor Mail, the only one that can be used.",
  stored: "fixture-lantern-mail",
  options: [
    { value: "fixture-harbor-mail", label: "Harbor Mail" },
    { value: "fixture-lantern-mail", label: "Lantern Mail (not usable)" },
  ],
};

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

export function CapabilityProvidersFixture() {
  return (
    <div data-surface-id="capability-providers" className="flex flex-col gap-8">
      <FixtureState label="Provider choice left on automatic" state="automatic">
        <CapabilityProviderSection choices={[AUTOMATIC]} />
      </FixtureState>
      <FixtureState label="Provider choice with a stored provider" state="chosen">
        <CapabilityProviderSection choices={[CHOSEN]} />
      </FixtureState>
      <FixtureState label="Provider choice with a stored provider that is not usable" state="stored-not-usable">
        <CapabilityProviderSection choices={[STORED_NOT_USABLE]} />
      </FixtureState>
    </div>
  );
}
