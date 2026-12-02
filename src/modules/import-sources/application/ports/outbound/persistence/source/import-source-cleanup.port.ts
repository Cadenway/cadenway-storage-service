import type { ImportSourceCleanupLease } from '../../../../models/source/import-source-cleanup-lease.model.js';

/** System access to the due sources of every organization, for the cleanup job only. */
export interface ImportSourceCleanup {
  // #region Methods
  /**
   * Claims at most `limit` sources whose cleanup is due, oldest first, skipping those another
   * worker holds, and pushes their due time `leaseMs` ahead so a failed erasure retries later.
   */
  claim(limit: number, leaseMs: number): Promise<readonly ImportSourceCleanupLease[]>;

  /**
   * Forgets a source whose objects were erased, unless a deletion moved its due time since the
   * claim.
   *
   * @returns Whether the source was forgotten.
   */
  forget(lease: ImportSourceCleanupLease): Promise<boolean>;
  // #endregion
}
