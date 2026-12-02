import type { ImportSource } from '../../../domain/aggregates/source/import-source.aggregate.js';

/** A source and the entity tag of its published copy, as read in a tenant transaction. */
export interface ImportSourceEntry {
  // #region Properties
  /** The source or tombstone. */
  readonly source: ImportSource;

  /** Entity tag of the write-once copy once published, `null` before. */
  readonly storedEtag: string | null;
  // #endregion
}
