// Model-price-list capability contract (SDK ABI 2.15.0, cinatra#5066).
//
// An extension supplies a price list of models by registering a provider under
// the capability id `model-price-list` through `ctx.capabilities` (the existing
// `capabilities` grant). It only answers the read: the host decides when to
// ask, checks every row, stores the prices and computes every cost.
//
// The host asks ONE provider: the one chosen for the capability, else the only
// one registered. With several registered and none chosen it asks none.
//
// What the host does with an answer:
//   - a row of the wrong shape is dropped and the good rows are used;
//   - an empty answer, an answer that is not a list and a read that throws
//     change no stored price;
//   - a model the answer does not name keeps its stored price;
//   - a row never sets a stored price to zero, and a row without a cached-input
//     price keeps the stored one;
//   - a price a person entered is never replaced.
//
// This module declares the provider shape only. The capability id is a host
// value: MODEL_PRICE_LIST_CAPABILITY is defined beside the other host
// capability ids in host-connector-services-contract.ts and exported only
// through the host-only `./internal` subpath (an extension inlines the string
// literal).

/** One model's prices, in US dollars per million tokens. */
export type ModelPriceListRow = {
  /** The model's provider, as the list names it. */
  provider: string;
  /** The model name as a call reports it, without a provider prefix. */
  model: string;
  inputPerMillion: number;
  outputPerMillion: number;
  /** Absent when the list states no separate price for cached input. */
  cachedInputPerMillion?: number;
};

/** The provider an extension registers under the `model-price-list` capability. */
export type ModelPriceListProvider = {
  /** The whole list as it stands now. Throws when the list cannot be read. */
  readPriceList(): Promise<ModelPriceListRow[]>;
};
