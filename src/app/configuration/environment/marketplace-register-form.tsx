import {
  GuardedTraderQuestion,
  TraderQuestionGuard,
  type TraderQuestionPreview,
} from "@/components/trader-question";
import { Button } from "@/components/ui/button";

import { requestMarketplacePublishAction } from "./marketplace-publish-actions";
import { MarketplaceTermsCheckbox } from "./marketplace-terms-checkbox";

/**
 * The registration form of the Cinatra Marketplace card. Only the
 * design-fixtures conformance page passes the preview props.
 */
export function MarketplaceRegisterForm({
  askTrader,
  ...preview
}: { askTrader: boolean } & TraderQuestionPreview) {
  return (
    <TraderQuestionGuard asks={askTrader} {...preview}>
      <form action={requestMarketplacePublishAction} className="flex flex-col gap-3">
        <p className="text-sm text-muted-foreground">
          This instance is not yet registered as a marketplace vendor. The vendor namespace will be
          the instance namespace{askTrader ? "." : "; no further input is required."}
        </p>
        {askTrader ? <GuardedTraderQuestion /> : null}
        <MarketplaceTermsCheckbox />
        <div className="flex justify-end">
          <Button type="submit" variant="default">
            Register as a vendor
          </Button>
        </div>
      </form>
    </TraderQuestionGuard>
  );
}
