import type { ImportSourceDeclaration } from './import-source-declaration.value-object.js';

/** Persisted state of one import source. */
export interface ImportSourceSnapshot extends ImportSourceDeclaration {
  // #region Properties
  /** `pending` while task-service may read it, `deleted` once fenced for erasure. */
  readonly status: 'pending' | 'deleted';

  /** Exclusive expiry of the signed transfer, at most five minutes after its signing. */
  readonly transferExpiresAt: Date;

  /** When the cleanup job erases the objects and forgets the source. */
  readonly cleanupAfter: Date;
  // #endregion
}
