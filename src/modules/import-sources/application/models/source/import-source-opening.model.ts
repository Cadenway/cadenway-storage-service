import type { ImportSourceContent } from './import-source-content.model.js';

/**
 * Outcome of opening a stored import file: its verified content, no object because the transfer
 * never arrived, or an object whose length or detected type differs from the declaration.
 */
export type ImportSourceOpening =
  | { readonly status: 'ready'; readonly content: ImportSourceContent }
  | { readonly status: 'missing' }
  | { readonly status: 'mismatch' };
