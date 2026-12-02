import type { ImportSourceFile } from './import-source-file.value-object.js';

/** Persisted state of one import source or of the tombstone of an upload id never signed. */
export interface ImportSourceSnapshot {
  // #region Properties
  /** Organization and task-service upload id that identify the source. */
  readonly organizationId: string;
  readonly uploadId: string;

  /**
   * `pending` until a read publishes the verified copy, `stored` after, `deleted` once fenced for
   * erasure.
   */
  readonly status: 'pending' | 'stored' | 'deleted';

  /** The signed file; `null` only for a tombstone, always `deleted`. */
  readonly file: ImportSourceFile | null;

  /** When the cleanup job erases the objects and forgets the source. */
  readonly cleanupAfter: Date;
  // #endregion
}
