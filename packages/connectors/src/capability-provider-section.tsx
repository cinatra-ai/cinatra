import { Suspense } from "react";

import { BoundedSelectContent } from "@/components/bounded-overlays";
import { SearchParamToast, type SearchParamToastConfig } from "@/components/search-param-toast";
import { Button } from "@/components/ui/button";
import { Field, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

import { setCapabilityProviderAction } from "./capability-provider-actions";
import type { CapabilityProviderChoice } from "./capability-provider-choices";

// Kept in lockstep with the codes ./capability-provider-actions.ts emits.
const PROVIDER_FLASH_TOASTS: SearchParamToastConfig[] = [
  { param: "saved", value: "provider", message: "Provider saved.", variant: "success" },
  { param: "error", value: "unknown-capability", message: "That setting isn't recognized.", variant: "error" },
  { param: "error", value: "provider-not-installed", message: "That provider isn't installed. Choose another one.", variant: "error" },
  { param: "error", value: "provider-not-usable", message: "That provider can't be used for this, so nothing was saved. Choose another one.", variant: "error" },
];

/**
 * The provider choice of each capability several installed connectors provide,
 * and of each one with a stored choice (cinatra#5122). Row and section layout of the email connectors page; the
 * select is the design system's own, with no style of its own. Draws no
 * section when there is nothing to choose. The caller renders it for a platform
 * admin only; the action checks the admin again.
 */
export function CapabilityProviderSection({ choices }: { choices: CapabilityProviderChoice[] }) {
  return (
    <>
      <Suspense fallback={null}>
        <SearchParamToast toasts={PROVIDER_FLASH_TOASTS} />
      </Suspense>
      {choices.length > 0 ? (
        <section data-testid="capability-providers" className="soft-panel mt-6 rounded-panel p-5">
          <p className="text-base font-semibold text-foreground">Providers</p>
          <p className="mt-1 text-sm text-muted-foreground">
            {choices.some((choice) => choice.fewerThanTwo)
              ? null
              : "More than one installed connector offers each of these. "}
            Choose which one is used.
          </p>

          <div className="mt-4 flex flex-col gap-5">
            {choices.map((choice) => (
              <form
                key={choice.capability}
                action={setCapabilityProviderAction}
                className="grid grid-cols-[minmax(0,1fr)] items-end gap-3 border-t border-line pt-4 sm:grid-cols-[minmax(0,1fr)_auto]"
              >
                <Input type="hidden" name="capability" value={choice.capability} />
                <div className="min-w-0 break-words">
                  <p className="text-sm font-semibold text-foreground">{choice.label}</p>
                  <p className="mt-1 text-xs text-muted-foreground">{choice.automatic}</p>
                  <Field className="mt-3">
                    <FieldLabel>Provider</FieldLabel>
                    {/* The key remounts the select on the saved value: the
                        browser resets the form after the action. */}
                    <Select key={choice.stored} name="packageName" defaultValue={choice.stored}>
                      <SelectTrigger className="w-full">
                        <SelectValue placeholder="Automatic" />
                      </SelectTrigger>
                      <BoundedSelectContent>
                        <SelectGroup>
                          <SelectItem value="">Automatic</SelectItem>
                          {choice.options.map((option) => (
                            <SelectItem key={option.value} value={option.value}>
                              <span className="truncate">{option.label}</span>
                            </SelectItem>
                          ))}
                        </SelectGroup>
                      </BoundedSelectContent>
                    </Select>
                  </Field>
                </div>
                <Button type="submit">Save</Button>
              </form>
            ))}
          </div>
        </section>
      ) : null}
    </>
  );
}
