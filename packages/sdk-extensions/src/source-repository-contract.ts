// Source-repository capability contract (SDK ABI 2.13.0, cinatra#5329 S5).
//
// A connector reads (and, optionally, replaces) the file tree of a source
// repository by registering a provider under the capability id
// `source-repository` through `ctx.capabilities` (the existing `capabilities`
// grant). Core keeps every intake limit and refusal; the provider only reads
// and writes the tree.
//
// TYPES ONLY: this module declares the provider shape. A host of this ABI
// does not read the capability yet.

/** The provider a connector registers under the `source-repository` capability. */
export type SourceRepositoryProvider = {
  parse(reference: string): { owner: string; repo: string; ref?: string } | null;
  resolveCommit(i: { owner: string; repo: string; ref?: string; connectionId?: string }): Promise<{ ref: string; commit: string }>;
  readTree(i: { owner: string; repo: string; commit: string; connectionId?: string }): Promise<Array<{ path: string; mode: string; size?: number; read(): Promise<Uint8Array> }>>;
  replaceTree?(i: { owner: string; repo: string; files: Array<{ path: string; bytes: Uint8Array }>; force?: boolean }): Promise<{ commit: string }>;
};
