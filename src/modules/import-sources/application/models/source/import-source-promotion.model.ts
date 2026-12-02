/**
 * Outcome of publishing the verified copy of a staged import file: no staged object because the
 * transfer never arrived, a staged object whose length, media type or first bytes break the
 * declaration (nothing is published), or the write-once copy and its entity tag.
 */
export type ImportSourcePromotion =
  | { readonly status: 'missing' }
  | { readonly status: 'mismatch' }
  | { readonly status: 'stored'; readonly etag: string };
