"use client";

import { useEffect, useState } from "react";

import type { MarketplaceDetailView } from "@/lib/marketplace-detail-view";

import { useInstallPanelScope } from "./extension-install-scope-panel";
import { VendorTextLink } from "./vendor-text-link";

/**
 * The install window's line with the vendor's terms of service and privacy
 * policy. The catalog card does not carry the addresses, so they are read with
 * the listing's detail when the window opens. No address, no line.
 */
export function InstallVendorLinks({ packageName }: { packageName: string }) {
  const { loadDetail } = useInstallPanelScope();
  // The reader of the moment the window opened. A new render of the screen (a
  // search, another tab) hands the window a new one, which must not read again.
  const [read] = useState(() => loadDetail);
  const [detail, setDetail] = useState<MarketplaceDetailView | null>(null);

  useEffect(() => {
    void read?.(packageName).then(
      (result) => {
        if (result.ok) setDetail(result.detail);
      },
      // A failed read leaves the window as it is, without the line.
      () => {},
    );
  }, [read, packageName]);

  const termsUrl = detail?.termsUrl;
  const privacyUrl = detail?.privacyUrl;
  if (!termsUrl && !privacyUrl) return null;

  return (
    <div data-testid="extension-install-panel-vendor-links" className="flex-none text-xs leading-4 text-muted-foreground">
      {termsUrl && <VendorTextLink href={termsUrl}>Terms of service</VendorTextLink>}
      {termsUrl && privacyUrl ? " · " : null}
      {privacyUrl && <VendorTextLink href={privacyUrl}>Privacy policy</VendorTextLink>}
    </div>
  );
}
