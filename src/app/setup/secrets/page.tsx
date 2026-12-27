// Deeplink: Initial setup SECRETS step; navigated to from setup orchestration,
// not from app chrome.
//
// cinatra#2502 — the step is called "Secrets" and is addressed at
// /setup/secrets. The old label reused "Connections", which is an established,
// distinct Cinatra concept (connector connections), so one word named two
// things. The route and the label are the same word on purpose: a route that
// spells the step differently from its label gives one step two names and the
// operator has to learn both. The old connections path 308s here — the
// redirect is declared in next.config.ts, which is the ONE place that may name
// it (the deep-link guard in
// src/app/configuration/environment/__tests__/connections-deeplink-guard.test.ts
// fails any other source that routes at it).
//
// cinatra#5500 — the step names no connection provider. The connection
// provider registers the `connection-service-setup` capability (SDK S2) from
// its own `register(ctx)`; this page reads its status, description and fields
// through `@/lib/connection-service-setup` and draws them, and the form saves
// through the same provider. The provider owns every text.
import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { ArrowRight, LinkIcon } from "lucide-react";
import { AlertDescription, AlertTitle } from "@/components/ui/alert";
import { StatusAlert } from "@/components/status-alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { FieldGroup, Field, FieldLabel } from "@/components/ui/field";
import {
  getConnectionServiceSetupProvider,
  type ConnectionServiceSetupField,
} from "@/lib/connection-service-setup";
import { getSetupWizardSteps, getFirstIncompleteStep } from "@/lib/setup-wizard";
import { requireActorContext } from "@/lib/auth-session";
import { isOrgAdmin } from "@/lib/connector-policy";
import { saveConnectionServiceSetupAction } from "./actions";

export const metadata: Metadata = { title: "Setup: Secrets" };

type SetupSecretsPageProps = {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
};

const HELP_CLASS = "text-xs font-normal text-muted-foreground";

// One field as the provider describes it. A `secret` field is always blank: a
// saved secret is never sent back (the contract never sets its `value`, and the
// page does not draw one even if it did), and a blank save keeps it. Its
// placeholder, a hint and no value, is drawn like any other field's.
function SetupField({ field }: { field: ConnectionServiceSetupField }) {
  return (
    <Field>
      <FieldLabel>{field.label}</FieldLabel>
      {field.kind === "secret" ? (
        <Input
          name={field.name}
          type="password"
          defaultValue=""
          placeholder={field.placeholder}
          required={field.required}
        />
      ) : field.kind === "url" ? (
        <InputGroup>
          <InputGroupAddon>
            <LinkIcon aria-hidden="true" />
          </InputGroupAddon>
          <InputGroupInput
            name={field.name}
            type="url"
            defaultValue={field.value ?? ""}
            placeholder={field.placeholder}
            required={field.required}
          />
        </InputGroup>
      ) : (
        <Input
          name={field.name}
          type="text"
          defaultValue={field.value ?? ""}
          placeholder={field.placeholder}
          required={field.required}
        />
      )}
      {field.help ? <span className={HELP_CLASS}>{field.help}</span> : null}
    </Field>
  );
}

// Flash outcomes surface via the shell-bypass setup layout's <SearchParamToast>
// (codes-only). The former inline ?error/?saved <Alert>s duplicated that wizard
// toast and are retired here.
export default async function SetupSecretsPage({ searchParams }: SetupSecretsPageProps) {
  // Before this page reads a setting: the stored values are for the people who may save them, by the rule the save
  // action asks (an owner or admin of the organization, or a platform admin). Anyone else is told so in place. (The step list around the page reads on its own which steps are done.) A redirect would loop, because the shell leads an unfinished setup back here.
  const actor = await requireActorContext();
  if (!isOrgAdmin(actor)) {
    return (
      <section>
        <h2 className="text-2xl font-semibold tracking-tight">Secrets</h2>
        <StatusAlert className="mt-6" data-testid="setup-secrets-admin-only" data-conformance-id="alert">
          <AlertTitle>An administrator completes this step</AlertTitle>
          <AlertDescription>
            Ask an administrator of this instance to finish the setup.
          </AlertDescription>
        </StatusAlert>
      </section>
    );
  }
  const resolvedSearchParams = await (searchParams ??
    Promise.resolve({} as Record<string, string | string[] | undefined>));
  // THE DELIBERATE-NAVIGATION MARKER (design spec `specs/app-setup.html` §IV,
  // and the same `?stay=1` contract /setup/key, /setup/name and /setup/model
  // already honour). A rail link carries it on its destination so the step it
  // lands on knows the operator ASKED for it and does not forward them on.
  //
  // cinatra#2502 made this load-bearing here for the first time: before this
  // issue the Secrets step could never be `done` (it left the rail the moment
  // it was satisfied), so its pill was never a revisit link and an
  // unconditional forward was harmless. Now the pill IS a link — and without
  // this read, clicking it would bounce the operator straight back to wherever
  // the wizard's frontier is, which is exactly the silent bounce §IV names.
  const stayRaw = resolvedSearchParams.stay;
  const stay = (Array.isArray(stayRaw) ? stayRaw[0] : stayRaw) === "1";

  const provider = getConnectionServiceSetupProvider();
  if (!provider) {
    // No installed connector provides the step: there is nothing to fill in.
    return (
      <section>
        <h2 className="text-2xl font-semibold tracking-tight">Secrets</h2>
        <StatusAlert className="mt-6" data-testid="setup-secrets-unavailable" data-conformance-id="alert">
          <AlertTitle>This step is not available</AlertTitle>
          <AlertDescription>
            No installed connector provides the connection service setup.
          </AlertDescription>
        </StatusAlert>
      </section>
    );
  }
  const setup = await provider.describe();

  if (setup.connected && !stay) {
    const steps = await getSetupWizardSteps();
    const next = getFirstIncompleteStep(steps);
    redirect(next?.href ?? "/");
  }

  // CARDLESS (cinatra#2502 item A, design spec `specs/app-setup.html` §I):
  // the step's fields sit directly on the wizard column. Rule #8 — white
  // `--surface-strong` is reserved for the elements the operator actually
  // touches (the inputs below), not for the container around them.
  return (
    <section>
      <div>
        <h2 className="text-2xl font-semibold tracking-tight">Secrets</h2>
        <p className="mt-3 max-w-[64ch] text-sm leading-[1.55] text-pretty text-muted-foreground">
          {setup.description}
        </p>
      </div>

      <form action={saveConnectionServiceSetupAction} className="mt-6 grid gap-4" data-conformance-id="form">
        <FieldGroup>
          {setup.fields.map((field) => (
            <SetupField key={field.name} field={field} />
          ))}
        </FieldGroup>
        <div className="flex justify-end">
          <Button type="submit">
            Continue
            <ArrowRight className="size-4" />
          </Button>
        </div>
      </form>
    </section>
  );
}
