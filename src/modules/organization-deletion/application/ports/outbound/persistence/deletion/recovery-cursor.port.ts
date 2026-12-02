import type { RecoveryLease } from '../../../../models/deletion/recovery-lease.model.js';
import type { RecoveryRetry } from '../../../../models/deletion/recovery-retry.model.js';

/** The single, leased position of the recovery of missed deletions, in system transactions. */
export interface RecoveryCursor {
  // #region Methods
  /** Leases the cursor, or returns `null` while another worker holds it. */
  acquire(): Promise<RecoveryLease | null>;

  /**
   * Saves the next position and the tombstones to try again, and extends the lease; `false` when
   * the lease was lost.
   */
  save(leaseId: string, cursor: string | null, retries: readonly RecoveryRetry[]): Promise<boolean>;

  /** Starts a full scan from the first page at `startedAt`; `false` when the lease was lost. */
  startFullScan(leaseId: string, startedAt: Date): Promise<boolean>;

  /** Records the full scan in progress as complete; `false` when the lease was lost. */
  completeFullScan(leaseId: string): Promise<boolean>;

  /** Ends the lease, keeping the saved position. */
  release(leaseId: string): Promise<void>;
  // #endregion
}
