import type { RecoveryRetry } from './recovery-retry.model.js';

/** The recovery cursor leased by one worker. */
export interface RecoveryLease {
  // #region Properties
  /** The lease its saves are compared against. */
  readonly id: string;

  /** Where the previous run stopped: the cursor of its last page, `null` from the first one. */
  readonly cursor: string | null;

  /** When the full scan in progress started from the first page, `null` when none is. */
  readonly fullScanStartedAt: Date | null;

  /** When the last completed full scan started, `null` before the first one. */
  readonly lastFullScanAt: Date | null;

  /** Tombstones whose application failed, tried again first; at most 100. */
  readonly retries: readonly RecoveryRetry[];
  // #endregion
}
