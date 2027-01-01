// What the settings cards get of the instance record: the fields they show and
// no other. A card's props can reach the browser, and a new field of the record
// does not cross by itself.

import type { ConsumerAttachment, InstanceIdentity } from "@/lib/instance-identity-store";

export type VendorCardIdentity = Pick<
  InstanceIdentity,
  "instanceNamespace" | "instanceDisplayName" | "vendorState" | "firstPublishedAt"
>;

export type StatusCardIdentity = Pick<
  InstanceIdentity,
  "vendorScope" | "vendorApplicationId" | "vendorApplicationRepairStuckAt"
>;

export type ConnectionCardIdentity = {
  consumerAttachment?: Pick<ConsumerAttachment, "marketplaceUsername" | "attachedAt" | "lastRefreshedAt">;
};

export const vendorCardIdentity = (identity: InstanceIdentity): VendorCardIdentity => ({
  instanceNamespace: identity.instanceNamespace,
  instanceDisplayName: identity.instanceDisplayName,
  vendorState: identity.vendorState,
  firstPublishedAt: identity.firstPublishedAt,
});

export const statusCardIdentity = (identity: InstanceIdentity): StatusCardIdentity => ({
  vendorScope: identity.vendorScope,
  vendorApplicationId: identity.vendorApplicationId,
  vendorApplicationRepairStuckAt: identity.vendorApplicationRepairStuckAt,
});

export function connectionCardIdentity({ consumerAttachment }: InstanceIdentity): ConnectionCardIdentity {
  if (!consumerAttachment) return {};
  const { marketplaceUsername, attachedAt, lastRefreshedAt } = consumerAttachment;
  return { consumerAttachment: { marketplaceUsername, attachedAt, lastRefreshedAt } };
}
